# FamilyClaw — Family Setup

FamilyClaw is one assistant for the whole household. Each member chats with it
privately, but it carries **one shared family memory**. This doc covers the
super-easy setup and how the family layer works.

## The model: private chats, shared memory

- **One family agent group.** Every member's DM is a separate `messaging_group`
  wired to the SAME agent group with `session_mode='shared'`.
- That yields a **separate conversation per person** (private) that all share the
  same agent-group filesystem, `.claude-shared/` (mnemon graph), and
  `CLAUDE.local.md` (the family memory). See [isolation-model.md](isolation-model.md).
- The assistant always knows who is speaking via `sender`/`senderId` on each
  message, so it attributes facts to the right person and never leaks one
  member's private chat into another's.

The family group's `CLAUDE.local.md` is seeded with a **roster + shared-notes**
scaffold (`familyMemorySeed`, `src/family/wire-member.ts`). Enable mnemon
(`/add-mnemon`) for durable graph memory shared across every member's session.

## Quick start

The easiest path is **family-mode setup** — one flow that ends with an invite
link. Run `/setup-family`, or do it directly:

```bash
export FAMILYCLAW_FAMILY_NAME="Smith"
export TELEGRAM_BOT_USERNAME="smith_family_bot"   # optional, for a tap-to-join link
bash familyclaw.sh                                # base install + Telegram pairing
```

With `FAMILYCLAW_FAMILY_NAME` set, the Telegram step bootstraps ONE family agent
group (shared memory) with the paired user as the first parent and prints an
**invite link** — instead of a single-user DM agent. Telegram ships in trunk and
the default credential path is the native proxy (one Anthropic key/token in
`.env`, no second installer).

**Already installed?** Create the family directly:

```bash
pnpm init-family \
  --family-name "Smith" \
  --parent-id telegram:123456 \
  --parent-platform-id telegram:123456 \
  --parent-name "Mom" \
  --bot smith_family_bot     # telegram bot username, for a tap-to-join link
```

Either way: **invite the rest of the family** — share the printed link, or run
`ncl family invite --role member` (or `--role parent`) any time.

## Invites are channel-agnostic

When a new member taps the deep link, Telegram sends the bot `/start fam_<token>`.
The host **router interceptor** (`src/family/invites.ts`, registered via
`src/family/index.ts`) claims that first message, wires the member into the
family group with `session_mode='shared'`, marks the token used, and hands off a
welcome. The same `/join fam_<token>` works on WhatsApp or iMessage — **no
channel-adapter changes are needed**, because consumption lives in the router,
not the adapter.

## Roles

Lightweight roles map onto the existing privilege model (no new tables):

| Family role | Maps to |
|-------------|---------|
| parent | global `owner` (first parent) or scoped `admin` on the family group |
| member | `agent_group_members` row only (unprivileged access gate) |

## `ncl family`

```
ncl family roster [--group <id>]                 # who's in the family + roles
ncl family invite --role parent|member [--bot <username>] [--ttl-hours <n>]
ncl family remove --user <id>                    # revoke access (membership + scoped role)
```

`--group` is optional when only one agent group exists (the common family case).

Key files: `src/family/wire-member.ts` (shared wiring + memory seed),
`src/family/invites.ts` (token store + interceptor), `src/cli/resources/family.ts`
(CLI), `src/db/migrations/016-family-invites.ts`, `scripts/init-family.ts`.

## Channels

- **Telegram (primary) ships in trunk** — vendored adapter, pairing, the
  `pair-telegram` setup step, and the `@chat-adapter/telegram` dep. A fresh
  FamilyClaw install needs no `git fetch` to use Telegram. `/add-telegram` is
  verify-only.
- **WhatsApp** and **iMessage** install on demand via `/add-whatsapp` and
  `/add-imessage` (from the `channels` branch on your repo). They are kept out
  of trunk deliberately: WhatsApp pulls `@whiskeysockets/baileys` (a heavy,
  native-leaning dependency tree) and iMessage is macOS-only — baking either
  into every base install isn't worth it for a secondary channel. Invite/roster
  work on all three regardless, because invite consumption is channel-agnostic
  (router interceptor, not adapter code).

Other channel skills remain available but are de-emphasized for families.
