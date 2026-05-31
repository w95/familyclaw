/**
 * Family invite tokens.
 *
 * `ncl family invite` mints a single-use token (`fam_<random>`). A new member
 * joins by sending it to the bot — via a Telegram deep link (which delivers
 * `/start fam_xxx`) or by typing `/join fam_xxx` on any channel. The router's
 * pre-route interceptor (`tryConsumeFamilyInvite`) claims that first message,
 * wires the member into the family agent group with session_mode='shared', and
 * hands off a welcome. Channel-agnostic — no channel-adapter changes required.
 */
import { getAgentGroup } from '../db/agent-groups.js';
import { getDb } from '../db/connection.js';
import { log } from '../log.js';
import { addMessageInterceptor, routeInbound } from '../router.js';
import type { InboundEvent } from '../channels/adapter.js';
import { wireDmToFamily, type FamilyRole } from './wire-member.js';

export interface FamilyInvite {
  token: string;
  agent_group_id: string;
  role: FamilyRole;
  created_at: string;
  expires_at: string | null;
  used_at: string | null;
  used_by: string | null;
}

function randomToken(): string {
  // No Date.now()/Math.random() restriction here (host runtime, not a workflow
  // script). Keep it short and URL/command safe.
  return `fam_${Math.random().toString(36).slice(2, 10)}`;
}

/** Mint a single-use invite for a family agent group. */
export function createInvite(agentGroupId: string, role: FamilyRole = 'member', ttlHours?: number): FamilyInvite {
  const ag = getAgentGroup(agentGroupId);
  if (!ag) throw new Error(`agent group not found: ${agentGroupId}`);

  const now = new Date();
  const token = randomToken();
  const expiresAt = ttlHours ? new Date(now.getTime() + ttlHours * 3600_000).toISOString() : null;

  getDb()
    .prepare(
      `INSERT INTO family_invites (token, agent_group_id, role, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(token, agentGroupId, role, now.toISOString(), expiresAt);

  return {
    token,
    agent_group_id: agentGroupId,
    role,
    created_at: now.toISOString(),
    expires_at: expiresAt,
    used_at: null,
    used_by: null,
  };
}

/** Build the join surfaces for a token. botUsername is optional (Telegram). */
export function inviteLinks(token: string, botUsername?: string): { code: string; command: string; deepLink?: string } {
  return {
    code: token,
    command: `/join ${token}`,
    deepLink: botUsername ? `https://t.me/${botUsername}?start=${token}` : undefined,
  };
}

const TOKEN_RE = /\bfam_[a-z0-9]{4,}\b/i;

/** Extract a `fam_…` token from a `/start`, `/join`, or bare message. */
export function extractInviteToken(text: string): string | null {
  const m = TOKEN_RE.exec(text.trim());
  return m ? m[0].toLowerCase() : null;
}

function parseContent(raw: string): { text: string; sender?: string; senderId?: string } {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return {
      text: typeof o.text === 'string' ? o.text : '',
      sender: typeof o.sender === 'string' ? o.sender : undefined,
      senderId: typeof o.senderId === 'string' ? o.senderId : undefined,
    };
  } catch {
    return { text: raw };
  }
}

/**
 * Router pre-route interceptor. Returns true (message consumed) when the event
 * carries a valid, unused invite token and the member is wired successfully.
 */
export async function tryConsumeFamilyInvite(event: InboundEvent): Promise<boolean> {
  const { text, sender, senderId } = parseContent(event.message.content);
  if (!text) return false;
  const token = extractInviteToken(text);
  if (!token) return false;

  const invite = getDb().prepare('SELECT * FROM family_invites WHERE token = ?').get(token) as FamilyInvite | undefined;
  if (!invite) return false; // not our token — let normal routing handle it

  if (invite.used_at) {
    log.warn('Family invite already used', { token, usedBy: invite.used_by });
    return false;
  }
  if (invite.expires_at && new Date(invite.expires_at).getTime() < Date.now()) {
    log.warn('Family invite expired', { token, expiresAt: invite.expires_at });
    return false;
  }

  const ag = getAgentGroup(invite.agent_group_id);
  if (!ag) {
    log.error('Family invite points at a missing agent group', { token, agentGroupId: invite.agent_group_id });
    return false;
  }

  const displayName = sender?.trim() || 'Family member';
  const result = wireDmToFamily({
    channel: event.channelType,
    platformId: event.platformId,
    userId: senderId || event.platformId,
    displayName,
    agentGroup: ag,
    role: invite.role,
  });

  getDb()
    .prepare('UPDATE family_invites SET used_at = ?, used_by = ? WHERE token = ?')
    .run(new Date().toISOString(), result.userId, token);

  log.info('Family invite consumed', { token, userId: result.userId, agentGroupId: ag.id, role: result.role });

  // Hand off a welcome by re-routing a synthesized system message into the
  // now-wired DM. The join code itself is consumed (we return true), so the
  // member's first real interaction is the greeting.
  const welcome: InboundEvent = {
    ...event,
    message: {
      ...event.message,
      id: `${event.message.id}-welcome`,
      content: JSON.stringify({
        text: `System instruction: ${displayName} just joined the family via an invite. Greet them warmly, note their role is "${result.role}", and ask how you can help. Keep it brief.`,
        sender: displayName,
        senderId: result.userId,
      }),
    },
  };
  try {
    await routeInbound(welcome);
  } catch (err) {
    log.warn('Family invite: welcome routing failed (member still wired)', { token, err });
  }

  return true;
}

/** Register the interceptor. Called at module load. */
export function registerFamilyInviteInterceptor(): void {
  addMessageInterceptor(tryConsumeFamilyInvite);
}
