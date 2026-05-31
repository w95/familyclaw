/**
 * Bootstrap a FamilyClaw family.
 *
 * Creates ONE family agent group (with shared-memory seed), wires the first
 * parent's DM into it with session_mode='shared', and mints an invite link for
 * the rest of the family. Members who tap the link / send the code are wired
 * automatically by the router's family-invite interceptor — no per-member
 * setup, no channel-adapter changes.
 *
 * Reuses the shared wiring helper (src/family/wire-member.ts) so the bootstrap
 * and the invite path stay in lockstep.
 *
 * Usage:
 *   pnpm exec tsx scripts/init-family.ts \
 *     --family-name "Smith" \
 *     --channel telegram \
 *     --parent-id telegram:123456 \
 *     --parent-platform-id telegram:123456 \
 *     --parent-name "Mom" \
 *     [--bot smith_family_bot]      # telegram bot username, for a tap-to-join link
 *
 * Requires the central DB to exist (run setup first). Idempotent: re-running
 * reuses the family group and parent wiring.
 */
import path from 'path';

import { DATA_DIR } from '../src/config.js';
import { createAgentGroup, getAgentGroupByFolder } from '../src/db/agent-groups.js';
import { initDb } from '../src/db/connection.js';
import { updateContainerConfigScalars } from '../src/db/container-configs.js';
import { runMigrations } from '../src/db/migrations/index.js';
import { createInvite, inviteLinks } from '../src/family/invites.js';
import { familyMemorySeed, wireDmToFamily } from '../src/family/wire-member.js';
import { initGroupFilesystem } from '../src/group-init.js';
import { normalizeName } from '../src/modules/agent-to-agent/db/agent-destinations.js';

interface Args {
  familyName: string;
  channel: string;
  parentId: string;
  parentPlatformId: string;
  parentName: string;
  bot?: string;
}

function parseArgs(argv: string[]): Args {
  const out: Partial<Args> = { channel: 'telegram' };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    switch (argv[i]) {
      case '--family-name':
        out.familyName = v;
        i++;
        break;
      case '--channel':
        out.channel = (v ?? '').toLowerCase();
        i++;
        break;
      case '--parent-id':
        out.parentId = v;
        i++;
        break;
      case '--parent-platform-id':
        out.parentPlatformId = v;
        i++;
        break;
      case '--parent-name':
        out.parentName = v;
        i++;
        break;
      case '--bot':
        out.bot = v;
        i++;
        break;
    }
  }
  const required: (keyof Args)[] = ['familyName', 'parentId', 'parentPlatformId', 'parentName'];
  const missing = required.filter((k) => !out[k]);
  if (missing.length) {
    console.error(
      `Missing required args: ${missing.map((k) => `--${k.replace(/([A-Z])/g, '-$1').toLowerCase()}`).join(', ')}`,
    );
    console.error('See scripts/init-family.ts header for usage.');
    process.exit(2);
  }
  return {
    familyName: out.familyName!,
    channel: out.channel!,
    parentId: out.parentId!,
    parentPlatformId: out.parentPlatformId!,
    parentName: out.parentName!,
    bot: out.bot,
  };
}

function generateId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function main(): void {
  const args = parseArgs(process.argv.slice(2));
  const db = initDb(path.join(DATA_DIR, 'v2.db'));
  runMigrations(db);

  // 1. Family agent group + shared-memory seed.
  const folder = `family-${normalizeName(args.familyName)}`;
  let ag = getAgentGroupByFolder(folder);
  if (!ag) {
    createAgentGroup({
      id: generateId('ag'),
      name: `${args.familyName} Family`,
      folder,
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    ag = getAgentGroupByFolder(folder)!;
    console.log(`Created family agent group: ${ag.id} (${folder})`);
  } else {
    console.log(`Reusing family agent group: ${ag.id} (${folder})`);
  }
  initGroupFilesystem(ag, { instructions: familyMemorySeed(`${args.familyName} Family`) });
  // The first family is the owner agent group → global CLI access.
  updateContainerConfigScalars(ag.id, { cli_scope: 'global' });

  // 2. Wire the first parent (role=parent → global owner since none exists yet).
  const parent = wireDmToFamily({
    channel: args.channel,
    platformId: args.parentPlatformId,
    userId: args.parentId,
    displayName: args.parentName,
    agentGroup: ag,
    role: 'parent',
  });

  // 3. Mint an invite for the rest of the family.
  const invite = createInvite(ag.id, 'member');
  const links = inviteLinks(invite.token, args.bot);

  console.log('');
  console.log('Family ready.');
  console.log(`  family:  ${args.familyName} [${ag.id}]`);
  console.log(`  parent:  ${args.parentName} (${parent.userId}) — owner`);
  console.log('');
  console.log('Invite the rest of the family:');
  if (links.deepLink) console.log(`  Tap-to-join:  ${links.deepLink}`);
  console.log(`  Or send to the bot:  ${links.command}`);
  console.log('');
  console.log('New members are wired automatically on first contact and share the family memory.');
}

main();
