/**
 * Family wiring invariants — "private chats, shared memory":
 * multiple members wire to ONE agent group, each via their own DM messaging
 * group, all with session_mode='shared'. Roles map onto user_roles +
 * agent_group_members. Plus invite token mint/extract.
 */
import fs from 'fs';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../config.js', async () => {
  const actual = await vi.importActual('../config.js');
  return { ...actual, DATA_DIR: '/tmp/familyclaw-test-family' };
});

// Stub the router so invites.ts can import addMessageInterceptor/routeInbound
// without pulling the full routing stack into the test.
vi.mock('../router.js', () => ({
  addMessageInterceptor: vi.fn(),
  routeInbound: vi.fn().mockResolvedValue(undefined),
}));

const TEST_DIR = '/tmp/familyclaw-test-family';

import { initTestDb, closeDb, runMigrations, createAgentGroup, getDb } from '../db/index.js';
import { getAgentGroup } from '../db/agent-groups.js';
import { wireDmToFamily, familyMemorySeed } from './wire-member.js';
import { createInvite, extractInviteToken, inviteLinks } from './invites.js';

function makeFamilyGroup(): ReturnType<typeof getAgentGroup> {
  createAgentGroup({
    id: 'ag-family',
    name: 'Smith Family',
    folder: 'family-smith',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  return getAgentGroup('ag-family');
}

describe('wireDmToFamily — private chats, shared memory', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    runMigrations(initTestDb());
  });
  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('wires multiple members to one agent group, each a distinct shared session', () => {
    const ag = makeFamilyGroup()!;

    const mom = wireDmToFamily({
      channel: 'telegram',
      platformId: '111',
      userId: '111',
      displayName: 'Mom',
      agentGroup: ag,
      role: 'parent',
    });
    const dad = wireDmToFamily({
      channel: 'telegram',
      platformId: '222',
      userId: '222',
      displayName: 'Dad',
      agentGroup: ag,
      role: 'member',
    });

    const wirings = getDb()
      .prepare(
        'SELECT messaging_group_id, agent_group_id, session_mode FROM messaging_group_agents ORDER BY messaging_group_id',
      )
      .all() as { messaging_group_id: string; agent_group_id: string; session_mode: string }[];

    expect(wirings).toHaveLength(2);
    // Same agent group …
    expect(new Set(wirings.map((w) => w.agent_group_id))).toEqual(new Set(['ag-family']));
    // … distinct messaging groups (separate private conversations) …
    expect(wirings[0].messaging_group_id).not.toBe(wirings[1].messaging_group_id);
    // … all shared mode (shared agent filesystem + memory).
    expect(wirings.every((w) => w.session_mode === 'shared')).toBe(true);

    expect(mom.newlyWired).toBe(true);
    expect(dad.newlyWired).toBe(true);
    expect(mom.userId).toBe('telegram:111');
  });

  it('first parent becomes global owner; second parent becomes scoped admin', () => {
    const ag = makeFamilyGroup()!;
    wireDmToFamily({
      channel: 'telegram',
      platformId: '111',
      userId: '111',
      displayName: 'Mom',
      agentGroup: ag,
      role: 'parent',
    });
    wireDmToFamily({
      channel: 'telegram',
      platformId: '222',
      userId: '222',
      displayName: 'Dad',
      agentGroup: ag,
      role: 'parent',
    });

    const roles = getDb().prepare('SELECT user_id, role, agent_group_id FROM user_roles ORDER BY user_id').all() as {
      user_id: string;
      role: string;
      agent_group_id: string | null;
    }[];

    const mom = roles.find((r) => r.user_id === 'telegram:111');
    const dad = roles.find((r) => r.user_id === 'telegram:222');
    expect(mom).toMatchObject({ role: 'owner', agent_group_id: null });
    expect(dad).toMatchObject({ role: 'admin', agent_group_id: 'ag-family' });
  });

  it('member role grants membership only (no role row)', () => {
    const ag = makeFamilyGroup()!;
    wireDmToFamily({
      channel: 'telegram',
      platformId: '333',
      userId: '333',
      displayName: 'Kid',
      agentGroup: ag,
      role: 'member',
    });

    const roleCount = (
      getDb().prepare("SELECT COUNT(*) c FROM user_roles WHERE user_id = 'telegram:333'").get() as { c: number }
    ).c;
    const memberCount = (
      getDb().prepare("SELECT COUNT(*) c FROM agent_group_members WHERE user_id = 'telegram:333'").get() as {
        c: number;
      }
    ).c;
    expect(roleCount).toBe(0);
    expect(memberCount).toBe(1);
  });

  it('is idempotent — re-wiring the same member adds no duplicate wiring', () => {
    const ag = makeFamilyGroup()!;
    wireDmToFamily({
      channel: 'telegram',
      platformId: '111',
      userId: '111',
      displayName: 'Mom',
      agentGroup: ag,
      role: 'parent',
    });
    const second = wireDmToFamily({
      channel: 'telegram',
      platformId: '111',
      userId: '111',
      displayName: 'Mom',
      agentGroup: ag,
      role: 'parent',
    });
    expect(second.newlyWired).toBe(false);
    const c = (getDb().prepare('SELECT COUNT(*) c FROM messaging_group_agents').get() as { c: number }).c;
    expect(c).toBe(1);
  });

  it('familyMemorySeed includes roster + shared-notes scaffold', () => {
    const seed = familyMemorySeed('Smith Family');
    expect(seed).toContain('Smith Family');
    expect(seed).toContain('## Family roster');
    expect(seed).toContain('## Shared notes');
  });
});

describe('family invites', () => {
  beforeEach(() => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    runMigrations(initTestDb());
  });
  afterEach(() => {
    closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('mints a single-use token row', () => {
    makeFamilyGroup();
    const inv = createInvite('ag-family', 'member');
    expect(inv.token).toMatch(/^fam_[a-z0-9]+$/);
    const row = getDb().prepare('SELECT * FROM family_invites WHERE token = ?').get(inv.token);
    expect(row).toBeTruthy();
  });

  it('extractInviteToken handles /start, /join, and bare forms', () => {
    expect(extractInviteToken('/start fam_abcd1234')).toBe('fam_abcd1234');
    expect(extractInviteToken('/join fam_abcd1234')).toBe('fam_abcd1234');
    expect(extractInviteToken('fam_abcd1234')).toBe('fam_abcd1234');
    expect(extractInviteToken('hello there')).toBeNull();
  });

  it('inviteLinks builds a telegram deep link when a bot username is given', () => {
    const links = inviteLinks('fam_abcd1234', 'smithbot');
    expect(links.deepLink).toBe('https://t.me/smithbot?start=fam_abcd1234');
    expect(links.command).toBe('/join fam_abcd1234');
  });
});
