---
name: setup
description: Run initial FamilyClaw setup. Use when user wants to install FamilyClaw, configure it, or go through first-time setup. Triggers on "setup", "install", "configure familyclaw", or first-time setup requests.
---

# FamilyClaw Setup

Tell the user to run `bash familyclaw.sh` in their terminal. That script handles the full end-to-end setup — dependencies, container image, OneCLI vault, Anthropic credential, service, first agent, and optional channel wiring.

If they hit an error partway through, it will offer Claude-assisted recovery inline — no need to come back here.
