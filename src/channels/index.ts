// Channel self-registration barrel.
// Each import triggers the channel module's registerChannelAdapter() call.
//
// FamilyClaw ships its supported family channels in trunk: `cli` (always-on
// local terminal) and `telegram` (primary family channel — vendored, no
// upstream fetch needed). WhatsApp and iMessage install on demand via
// /add-whatsapp and /add-imessage (they append their own import here). Other
// channel skills work the same way from the `channels` branch.

import './cli.js';
import './telegram.js';
