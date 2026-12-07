/**
 * Identity invitations (route-handlers.md §3, updated for the landed
 * identity module): token hashing, single-use, expiry — the raw token
 * returns exactly once in the response.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { inviteMember } from "../../../../modules/identity/service.ts";

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    return jsonResponse(await inviteMember(ctx, prismaAdapter, await (req as Request).json()), 201);
  });
