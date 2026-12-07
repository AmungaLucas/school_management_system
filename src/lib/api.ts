/**
 * SchoolManSys - route bootstrap singleton (route-handlers.md §3). ONE
 * adapter instance, ONE session resolver; route files import from here and
 * stay free of framework and Prisma specifics.
 *
 * Two runners, matching the two authorization worlds:
 *   - runTenantRoute    → withTenantHandler flow (membership + permissions)
 *   - runPlatformRoute  → resolvePlatformContext (platform.* catalog; the
 *     one legitimate exception to tenant scoping, platform/context.ts)
 * Both return the §4 error envelope for every throw, unknown errors
 * included (500 INTERNAL, no internals leak).
 */
import { buildPrismaAdapter, type SchoolManSysPrismaAdapter } from "../adapters/prisma-adapter.ts";
import {
  withTenantHandler,
  jsonResponse,
  type TenantRouteHandler,
} from "../adapters/with-tenant.ts";
import { tenantFromRequest } from "./tenant-from-request.ts";
import { auth } from "../auth.ts";
import { prisma } from "./prisma.ts";
import { UnauthorizedError, toErrorEnvelope } from "../lib/tenancy/errors.ts";
import {
  resolvePlatformContext,
  runInPlatformContext,
  type PlatformContext,
} from "../modules/platform/context.ts";

export { jsonResponse };

export const prismaAdapter: SchoolManSysPrismaAdapter = buildPrismaAdapter(prisma);

/** Auth.js session → the { userId } the tenancy layer needs (null → 401). */
export async function resolveSession(): Promise<{ userId: string } | null> {
  const session = await auth();
  const userId = session?.user?.id;
  return userId ? { userId } : null;
}

function requestMetadata(request: Request): { ip?: string; ua?: string } {
  const forwarded = request.headers.get("x-forwarded-for");
  return {
    ip: forwarded ? forwarded.split(",")[0]!.trim() : undefined,
    ua: request.headers.get("user-agent") ?? undefined,
  };
}

/**
 * Wrap a tenant handler with the full flow and serialize the §4 envelope.
 * Route params close over in the route file (Next 15: params is a Promise).
 */
export async function runTenantRoute(request: Request, handler: TenantRouteHandler): Promise<Response> {
  const result = await withTenantHandler(
    {
      adapter: prismaAdapter,
      resolveSession,
      tenantFromRequest: (r) => tenantFromRequest(r as Parameters<typeof tenantFromRequest>[0]),
    },
    handler,
  )(request);
  return Response.json(result.body, { status: result.status });
}

/**
 * PUBLIC pre-auth routes (Safaricom/Paystack webhooks, invite acceptance,
 * password reset acceptance): no session and no tenant context — the handler
 * receives the raw Request. Every throw still funnels through the §4 envelope
 * (unknown errors → 500 INTERNAL, no internals leak).
 */
export async function runPublicRoute(
  request: Request,
  handler: (request: Request) => Promise<Response | unknown>,
): Promise<Response> {
  try {
    const produced = await handler(request);
    if (produced instanceof Response) return produced;
    return Response.json(produced, { status: 200 });
  } catch (err) {
    const envelope = toErrorEnvelope(err);
    return Response.json(envelope.body, { status: envelope.status });
  }
}

/** Platform console routes: session + isPlatformAdmin gate, then the service. */
export async function runPlatformRoute(
  request: Request,
  handler: (ctx: PlatformContext) => Promise<unknown>,
): Promise<Response> {
  try {
    const session = await resolveSession();
    if (!session) throw new UnauthorizedError();
    const meta = requestMetadata(request);
    const ctx = await resolvePlatformContext(prismaAdapter, {
      userId: session.userId,
      ip: meta.ip,
      ua: meta.ua,
    });
    const produced = await runInPlatformContext(ctx, () => handler(ctx));
    return Response.json(produced, { status: 200 });
  } catch (err) {
    const envelope = toErrorEnvelope(err);
    return Response.json(envelope.body, { status: envelope.status });
  }
}
