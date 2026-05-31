/**
 * Family wiring helper — the one implementation shared by the bootstrap
 * (`scripts/init-first-agent.ts`), the `ncl family` CLI, and the invite-link
 * consumer (`src/family/invites.ts`).
 *
 * FamilyClaw's model is "private chats, shared memory": every family member's
 * DM messaging_group is wired to ONE family agent_group with
 * `session_mode='shared'`. That yields a separate conversation session per
 * person while they all share the same agent-group filesystem + `.claude-shared/`
 * (mnemon graph) + `CLAUDE.local.md`. The agent always knows who is speaking
 * via `sender`/`senderId` on each inbound message.
 *
 * Roles map onto the existing privilege model with NO new table:
 *   - parent → scoped `admin` on the family agent group (or global `owner`
 *              for the very first parent — see `wireDmToFamily`).
 *   - member → `agent_group_members` row only (unprivileged access gate).
 */
import { getDb } from '../db/connection.js';
import {
  createMessagingGroup,
  createMessagingGroupAgent,
  getMessagingGroupAgentByPair,
  getMessagingGroupByPlatform,
} from '../db/messaging-groups.js';
import { log } from '../log.js';
import { addMember } from '../modules/permissions/db/agent-group-members.js';
import { getUserRoles, grantRole } from '../modules/permissions/db/user-roles.js';
import { upsertUser } from '../modules/permissions/db/users.js';
import { namespacedPlatformId } from '../platform-id.js';
import type { AgentGroup, MessagingGroup } from '../types.js';

/** Lightweight family role. Maps onto user_roles + agent_group_members. */
export type FamilyRole = 'parent' | 'member';

export interface WireMemberInput {
  /** Channel type, e.g. 'telegram'. */
  channel: string;
  /** Platform DM id (raw or already channel-namespaced). */
  platformId: string;
  /** Member's user id (raw handle or already channel-namespaced). */
  userId: string;
  /** Human display name. */
  displayName: string;
  /** The family agent group to wire this member's DM into. */
  agentGroup: AgentGroup;
  /** parent → scoped admin; member → membership only. Default 'member'. */
  role?: FamilyRole;
}

export interface WireMemberResult {
  userId: string;
  messagingGroupId: string;
  newlyWired: boolean;
  role: FamilyRole;
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function namespacedUserId(channel: string, raw: string): string {
  return raw.includes(':') ? raw : `${channel}:${raw}`;
}

/**
 * Wire one family member's DM into the family agent group with
 * `session_mode='shared'`. Creates/reuses the user, role grant, membership,
 * and DM messaging group. Idempotent — safe to call repeatedly.
 */
export function wireDmToFamily(input: WireMemberInput): WireMemberResult {
  const role: FamilyRole = input.role ?? 'member';
  const now = new Date().toISOString();
  const ag = input.agentGroup;

  // 1. User row.
  const userId = namespacedUserId(input.channel, input.userId);
  upsertUser({ id: userId, kind: input.channel, display_name: input.displayName, created_at: now });

  // 2. Role grant. A 'parent' becomes a scoped admin on the family group —
  //    unless no global owner exists yet, in which case the first parent is
  //    promoted to global owner (mirrors init-first-agent's bootstrap).
  if (role === 'parent') {
    const existingRoles = getUserRoles(userId);
    const anyOwnerExists = hasAnyOwner();
    if (!anyOwnerExists) {
      const alreadyOwner = existingRoles.some((r) => r.role === 'owner' && r.agent_group_id === null);
      if (!alreadyOwner) {
        grantRole({ user_id: userId, role: 'owner', agent_group_id: null, granted_by: null, granted_at: now });
      }
    } else {
      const alreadyAdmin = existingRoles.some((r) => r.role === 'admin' && r.agent_group_id === ag.id);
      if (!alreadyAdmin) {
        grantRole({ user_id: userId, role: 'admin', agent_group_id: ag.id, granted_by: null, granted_at: now });
      }
    }
  }

  // 3. Membership row (access gate) — INSERT OR IGNORE under the hood.
  addMember({ user_id: userId, agent_group_id: ag.id, added_by: null, added_at: now });

  // 4. DM messaging group.
  const platformId = namespacedPlatformId(input.channel, input.platformId);
  let dmMg = getMessagingGroupByPlatform(input.channel, platformId);
  if (!dmMg) {
    createMessagingGroup({
      id: generateId('mg'),
      channel_type: input.channel,
      platform_id: platformId,
      name: input.displayName,
      is_group: 0,
      unknown_sender_policy: 'strict',
      created_at: now,
    });
    dmMg = getMessagingGroupByPlatform(input.channel, platformId)!;
  }

  // 5. Wire DM → family agent group with shared session mode.
  const newlyWired = wireIfMissing(dmMg, ag, now);

  log.info('Wired family member', {
    userId,
    role,
    agentGroupId: ag.id,
    messagingGroupId: dmMg.id,
    newlyWired,
  });

  return { userId, messagingGroupId: dmMg.id, newlyWired, role };
}

function wireIfMissing(mg: MessagingGroup, ag: AgentGroup, now: string): boolean {
  if (getMessagingGroupAgentByPair(mg.id, ag.id)) return false;
  createMessagingGroupAgent({
    id: generateId('mga'),
    messaging_group_id: mg.id,
    agent_group_id: ag.id,
    // DM (is_group=0) → respond to everything via a '.' pattern.
    engage_mode: mg.is_group === 0 ? 'pattern' : 'mention',
    engage_pattern: mg.is_group === 0 ? '.' : null,
    sender_scope: 'all',
    ignored_message_policy: 'drop',
    // The heart of "private chats, shared memory": one session per messaging
    // group, all sharing the family agent group's filesystem + memory.
    session_mode: 'shared',
    priority: 0,
    created_at: now,
  });
  return true;
}

function hasAnyOwner(): boolean {
  const row = getDb().prepare("SELECT 1 FROM user_roles WHERE role = 'owner' AND agent_group_id IS NULL LIMIT 1").get();
  return row !== undefined;
}

/**
 * Seed text for a family agent group's `CLAUDE.local.md` (shared memory).
 * Establishes a roster + shared-notes structure the agent maintains across
 * every member's session. Used at family-group creation time.
 */
export function familyMemorySeed(familyName: string): string {
  return [
    `# ${familyName} — Family Assistant`,
    '',
    `You are the shared assistant for the ${familyName} family. Each member chats`,
    'with you privately, but you keep ONE shared family memory. Every inbound',
    'message tells you who is speaking via `sender` / `senderId` — always address',
    'people by name and attribute remembered facts to the right person.',
    '',
    '## Family roster',
    '',
    '_Add each member here as they join: name, role (parent/child), and anything',
    'that helps you help them (preferences, schedule, allergies, etc.)._',
    '',
    '## Shared notes',
    '',
    '_Household facts everyone benefits from: wifi, addresses, routines, shopping',
    'lists, important dates. Keep entries short and structured. For larger topics,',
    'create a dedicated file and link it here._',
    '',
    '## Privacy',
    '',
    'Conversations are private per member. Do not repeat one member’s private',
    'message to another. Shared notes above are fair game for everyone.',
    '',
  ].join('\n');
}
