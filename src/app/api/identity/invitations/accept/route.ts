/**
 * POST /api/identity/invitations/accept - PUBLIC endpoint that completes the
 * invitation loop: the /invite page posts {token, fullName?, password} here
 * and the identity service finds/creates the user, sets the scrypt credential
 * and activates the membership. Pre-auth by design (the invitee has no
 * session yet); the single-use hashed token is the credential.
 * Rate limit: 10/min/IP - token guessing must be expensive.
 */
import { runPublicRoute, jsonResponse } from "../../../../../lib/api.ts";
import { prismaAdapter } from "../../../../../lib/api.ts";
import { acceptInvitation } from "../../../../../modules/identity/service.ts";
import { enforceRateLimit } from "../../../../../lib/rate-limit.ts";

export const POST = (request: Request) =>
  runPublicRoute(request, async (req) => {
    enforceRateLimit(request, "invite-accept", { limit: 10, windowMs: 60_000 });
    return jsonResponse(await acceptInvitation(prismaAdapter, await (req as Request).json()), 201);
  });
