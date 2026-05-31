/**
 * `ncl family` — family roster + invite management.
 *
 * A thin family-oriented view over the existing entity model:
 *   - roster: who is in the family agent group and their role (parent/member)
 *   - invite: mint a single-use join token + Telegram deep link
 *   - remove: revoke a member's access (membership + scoped role)
 *
 * Roles map onto user_roles (parent = owner/admin) + agent_group_members
 * (member). See src/family/wire-member.ts.
 */
import { getAllAgentGroups } from '../../db/agent-groups.js';
import { getDb } from '../../db/connection.js';
import { createInvite, inviteLinks } from '../../family/invites.js';
import type { FamilyRole } from '../../family/wire-member.js';
import { registerResource } from '../crud.js';

/** Resolve the target family agent group: explicit --group, or the sole group. */
function resolveFamilyGroupId(args: Record<string, unknown>): string {
  const explicit = (args.group as string)?.trim();
  if (explicit) return explicit;
  const groups = getAllAgentGroups();
  if (groups.length === 1) return groups[0].id;
  if (groups.length === 0) throw new Error('no agent groups exist — run setup first');
  throw new Error('multiple agent groups exist — pass --group <agent-group-id>');
}

function normalizeRole(raw: unknown): FamilyRole {
  const r = (raw as string)?.trim().toLowerCase();
  if (r === 'parent' || r === 'admin') return 'parent';
  if (!r || r === 'member' || r === 'child' || r === 'kid') return 'member';
  throw new Error(`--role must be parent or member (got "${r}")`);
}

registerResource({
  name: 'family',
  plural: 'family',
  table: 'agent_group_members',
  description:
    "Family roster + invites. A family is one agent group wired to each member's DM with session_mode=shared (private chats, shared memory). Roles: parent (admin/owner) or member.",
  idColumn: 'user_id',
  scopeField: 'agent_group_id',
  columns: [
    { name: 'user_id', type: 'string', description: 'Member user id.' },
    { name: 'agent_group_id', type: 'string', description: 'Family agent group id.' },
    { name: 'added_at', type: 'string', description: 'When the member joined.' },
  ],
  operations: {},
  customOperations: {
    roster: {
      access: 'open',
      description: 'List family members and their roles. Use --group (optional if only one agent group).',
      handler: async (args) => {
        const groupId = resolveFamilyGroupId(args);
        return getDb()
          .prepare(
            `SELECT u.display_name AS name,
                    CASE
                      WHEN ro.user_id IS NOT NULL THEN 'parent (owner)'
                      WHEN ra.user_id IS NOT NULL THEN 'parent (admin)'
                      ELSE 'member'
                    END AS role,
                    u.kind AS channel,
                    u.id   AS user_id,
                    m.added_at AS joined_at
             FROM agent_group_members m
             JOIN users u ON u.id = m.user_id
             LEFT JOIN user_roles ro
               ON ro.user_id = u.id AND ro.role = 'owner' AND ro.agent_group_id IS NULL
             LEFT JOIN user_roles ra
               ON ra.user_id = u.id AND ra.role = 'admin' AND ra.agent_group_id = m.agent_group_id
             WHERE m.agent_group_id = ?
             ORDER BY m.added_at`,
          )
          .all(groupId);
      },
    },
    invite: {
      access: 'approval',
      description:
        'Mint a single-use family invite. Use --role parent|member (default member), --group (optional if one group), --bot <telegram_username> for a deep link, --ttl-hours <n>.',
      handler: async (args) => {
        const groupId = resolveFamilyGroupId(args);
        const role = normalizeRole(args.role);
        const ttl = args['ttl-hours'] ? Number(args['ttl-hours']) : undefined;
        const invite = createInvite(groupId, role, ttl);
        const links = inviteLinks(invite.token, (args.bot as string)?.trim() || undefined);
        return {
          token: invite.token,
          role,
          agent_group_id: groupId,
          expires_at: invite.expires_at,
          join_command: links.command,
          deep_link: links.deepLink ?? '(pass --bot <telegram_username> for a tap-to-join link)',
          instructions: `Share the deep link, or have them send "${links.command}" to the bot.`,
        };
      },
    },
    remove: {
      access: 'approval',
      description: 'Revoke a member from the family (membership + scoped role). Use --user and --group.',
      handler: async (args) => {
        const userId = (args.user as string)?.trim();
        const groupId = resolveFamilyGroupId(args);
        if (!userId) throw new Error('--user is required');
        const db = getDb();
        const m = db
          .prepare('DELETE FROM agent_group_members WHERE user_id = ? AND agent_group_id = ?')
          .run(userId, groupId);
        db.prepare("DELETE FROM user_roles WHERE user_id = ? AND role = 'admin' AND agent_group_id = ?").run(
          userId,
          groupId,
        );
        if (m.changes === 0) throw new Error('member not found in this family');
        return {
          removed: userId,
          agent_group_id: groupId,
          note: 'DM wiring left intact; access is now denied by the gate.',
        };
      },
    },
  },
});
