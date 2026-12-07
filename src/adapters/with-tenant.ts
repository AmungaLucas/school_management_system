/**
 * SchoolManSys - framework-free route-handler glue (no Next.js imports, no
 * Prisma imports). It binds the Next.js App Router (or any framework with a
 * headers-get request shape) to the tenancy layer:
 *
 *   session null                        → 401 UNAUTHENTICATED envelope
 *   resolveTenantContext(adapter, ...)  → TenantContext (membership, roles, perms)
 *   runInTenantContext(ctx, handler)    → handler runs with AsyncLocalStorage ctx
 *   any throw                           → toErrorEnvelope(err) → { status, body }
 *
 * The adapter argument is the object built by buildPrismaAdapter(prisma)
 * (src/adapters/prisma-adapter.ts); it satisfies MembershipReader, which is all
 * the glue needs to resolve a context. Handlers close over the module services
 * plus the same adapter object for their own port needs.
 *
 * RESULT CONTRACT (the caller's framework serializes): every wrapped handler
 * resolves to a plain { status, body } record - never a Response, never a
 * Next-specific type. Next.js App Router mapping:
 *
 *   const result = await POST(req);
 *   return Response.json(result.body, { status: result.status });
 *
 * Because this file returns records, it is unit-testable without Next and
 * without a database (pass a stub adapter + stub resolveSession).
 *
 * ERROR ENVELOPE: all errors flow through toErrorEnvelope
 * (src/lib/tenancy/errors.ts), producing { error: { code, message, fieldErrors? } }.
 * CrossTenantAccessError extends ForbiddenError with code CROSS_TENANT_BLOCKED
 * (httpStatus 403) and therefore surfaces correctly through the same envelope -
 * this guarantee is asserted by the parity checker.
 */
import { UnauthorizedError, toErrorEnvelope } from "../lib/tenancy/errors.ts";
import {
  resolveTenantContext,
  runInTenantContext,
  type MembershipReader,
  type TenantContext,
} from "../lib/tenancy/tenant-context.ts";

/** Minimal request shape: anything with headers.get(name) - Next Request, fetch Request, stubs. */
export interface HttpRequestLike {
  headers: { get(name: string): string | null };
}

export interface ResolvedSession {
  userId: string;
}

export interface WithTenantDeps {
  /** The built adapter object (buildPrismaAdapter(prisma)); MembershipReader is the required slice. */
  adapter: MembershipReader;
  /** Framework-provided session resolution (e.g. Auth.js `auth()`); null → 401 envelope. */
  resolveSession: (req: HttpRequestLike) => Promise<ResolvedSession | null>;
  /** Tenant selection from subdomain / x-tenant header / ?tenant= query - NEVER from a request body. */
  tenantFromRequest: (req: HttpRequestLike) => string;
}

/** Plain { status, body } record the host framework serializes (see header). */
export interface HandlerResult {
  status: number;
  body: unknown;
}

export type TenantRouteHandler<TReq extends HttpRequestLike = HttpRequestLike> = (
  ctx: TenantContext,
  req: TReq,
) => Promise<unknown>;

/** 200-by-default success record. Use e.g. jsonResponse(learner, 201). */
export function jsonResponse(body: unknown, status = 200): HandlerResult {
  return { status, body };
}

function isHandlerResult(value: unknown): value is HandlerResult {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return typeof v.status === "number" && "body" in v;
}

/**
 * Wrap a module handler with the full tenancy flow. Returns a plain async
 * function `(req) => Promise<HandlerResult>`; the caller's framework
 * serializes `body` with `status` (Next: `Response.json(result.body, { status: result.status })`).
 */
export function withTenantHandler<TReq extends HttpRequestLike>(
  deps: WithTenantDeps,
  handler: TenantRouteHandler<TReq>,
): (req: TReq) => Promise<HandlerResult> {
  return async (req: TReq): Promise<HandlerResult> => {
    try {
      const session = await deps.resolveSession(req);
      if (!session) throw new UnauthorizedError();

      // x-forwarded-for may carry a chain "client, proxy1, proxy2" - the left-most
      // entry is the originating client (set by the nearest trusted proxy).
      const forwarded = req.headers.get("x-forwarded-for");
      const ipAddress = forwarded ? forwarded.split(",")[0]!.trim() : undefined;
      const userAgent = req.headers.get("user-agent") ?? undefined;

      const ctx = await resolveTenantContext(deps.adapter, {
        userId: session.userId,
        tenantId: deps.tenantFromRequest(req),
        ipAddress,
        userAgent,
      });

      const produced = await runInTenantContext(ctx, () => handler(ctx, req));
      // Handlers may return a bare payload (200) or a jsonResponse record.
      return isHandlerResult(produced) ? produced : { status: 200, body: produced };
    } catch (err) {
      // AppError → its own { code, httpStatus } envelope (401/403/404/409/422,
      // incl. CROSS_TENANT_BLOCKED); anything else → 500 INTERNAL, no leaks.
      const envelope = toErrorEnvelope(err);
      return { status: envelope.status, body: envelope.body };
    }
  };
}
