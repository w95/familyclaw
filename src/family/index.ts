/**
 * Family module barrel. Imported for side effects by src/modules/index.ts.
 *
 * Registers the family-invite pre-route interceptor so a new member's first
 * message (a `fam_…` invite token) auto-wires them into the family agent group
 * with shared memory. See ./invites.ts and ./wire-member.ts.
 */
import { registerFamilyInviteInterceptor } from './invites.js';

registerFamilyInviteInterceptor();
