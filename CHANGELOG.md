# Changelog

All notable changes to FamilyClaw will be documented in this file.

## [0.1.0] - 2026-05-31

Initial release. FamilyClaw is a personal Claude assistant for the whole household — each member chats privately, but the assistant carries one shared family memory.

- **Private chats, shared family memory.** Every family member's DM wires to one family agent group (`session_mode='shared'`): a separate conversation per person over one shared agent filesystem, memory graph, and `CLAUDE.local.md`. The assistant always knows who's speaking.
- **Invite links + roster.** `ncl family invite --role parent|member` mints a Telegram deep link that auto-wires a new member on first contact. `ncl family roster` lists members and roles; `ncl family remove` revokes access.
- **Super-easy setup.** `bash familyclaw.sh` runs a short family profile (family name, one Anthropic credential, Telegram bot token, first parent), creates the family agent group with shared memory enabled, enables the service on boot, and prints an invite link for the rest of the household.
- **Family-friendly channels.** Telegram (primary), WhatsApp, and iMessage are the advertised channels; additional channel skills remain available behind an advanced path.
