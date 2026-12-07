/**
 * POST /api/identity/memberships/[id]/status - membership lifecycle
 * (identity.memberships.manage): ACTIVE / SUSPENDED / REVOKED. Accepts JSON or
 * the HTML form the Team screen posts, redirecting back on form submits.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { setMembershipStatus } from "../../../../../../modules/identity/service.ts";

async function readBody(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    return (await request.json()) as Record<string, string>;
  }
  const form = await request.formData();
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) out[k] = String(v);
  return out;
}

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx, req) => {
    const { id } = await params;
    const body = await readBody(req as Request);
    const result = await setMembershipStatus(ctx, prismaAdapter, {
      membershipId: id,
      status: String(body.status ?? ""),
      reason: body.reason,
    });
    if (body.__redirect) {
      return Response.redirect(new URL(String(body.__redirect), (req as Request).url), 303);
    }
    return jsonResponse(result);
  });
