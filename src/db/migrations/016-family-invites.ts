import type Database from 'better-sqlite3';
import type { Migration } from './index.js';

/**
 * family_invites — one-time invite tokens for adding a family member.
 *
 * `ncl family invite` mints a row and returns a join code / deep link. When a
 * new member's first message carries the code, the router's family interceptor
 * consumes the matching row (single-use, optional expiry) and wires their DM
 * to the family agent group with session_mode='shared'. Channel-agnostic: the
 * same token works over Telegram, WhatsApp, or iMessage.
 */
export const migration016: Migration = {
  version: 16,
  name: 'family-invites',
  up(db: Database.Database) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS family_invites (
        token          TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL,
        role           TEXT NOT NULL DEFAULT 'member',
        created_at     TEXT NOT NULL,
        expires_at     TEXT,
        used_at        TEXT,
        used_by        TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_family_invites_group ON family_invites(agent_group_id);
    `);
  },
};
