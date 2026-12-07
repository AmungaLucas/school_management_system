/**
 * POST /api/identity/password-reset/accept - PUBLIC endpoint on the
 * /password-reset page: consumes the single-use hashed token and sets the
 * new scrypt credential. Unknown/expired/used tokens all answer NotFound so
 * the endpoint cannot probe token validity. Rate limit: 10/min/IP.
 */
import { runPublicRoute, jsonResponse } from "../../../../../lib/api.ts";
import { prismaAdapter } from "../../../../../lib/api.ts";
import { performPasswordReset } from "../../../../../modules/identity/password-reset.ts";
import { enforceRateLimit } from "../../../../../lib/rate-limit.ts";

export const POST = (request: Request) =>
  runPublicRoute(request, async (req) => {
    enforceRateLimit(request, "password-reset-accept", { limit: 10, windowMs: 60_000 });
    return jsonResponse(await performPasswordReset(prismaAdapter, await (req as Request).json()));
  });
