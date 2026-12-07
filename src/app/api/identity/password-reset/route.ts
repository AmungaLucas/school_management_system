/**
 * POST /api/identity/password-reset - staff initiates a password reset for a
 * user in their school (identity.memberships.manage). The raw token comes
 * back ONCE in the response; there is no email channel in the MVP, so the
 * admin hands the /password-reset?token=... link to the user directly.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { initiatePasswordReset } from "../../../../modules/identity/password-reset.ts";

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

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const body = await readBody(req as Request);
    const result = await initiatePasswordReset(ctx, prismaAdapter, String(body.userId ?? ""));
    if (body.__redirect) {
      // Team screen flow: the raw token is shown ONCE in a banner; never logged.
      return Response.redirect(
        new URL(
          `/team?reset_token=${encodeURIComponent(result.token)}&reset_email=${encodeURIComponent(result.email)}`,
          (req as Request).url,
        ),
        303,
      );
    }
    return jsonResponse(result, 201);
  });
