/**
 * SchoolManSys - platform console context (Document 04 §2.3-§2.4, platform.*).
 *
 * The platform module is the ONE legitimate exception to tenant scoping: it
 * operates ACROSS tenants by design (tenant provisioning, lifecycle, console
 * listings). It therefore does NOT build a TenantContext and never calls
 * assertSameTenant. Instead every platform operation runs in a PlatformContext
 * whose only guard is the platform.* permission catalog from
 * prisma/rbac-catalog.json, checked by requirePlatformPermission.
 *
 * MVP authorization model (documented decision): a single console role.
 * User.isPlatformAdmin is the one flag; every platform administrator holds ALL
 * three platform.* codes (platform.console.access, platform.tenants.view,
 * platform.tenants.manage). Finer-grained platform roles are post-MVP; the
 * permission set is modeled as a Set so the resolver can shrink without
 * touching call sites.
 *
 * Structure mirrors tenant-context.ts: AsyncLocalStorage carries the context
 * for the whole request; services read it through getPlatformContext() or
 * receive it explicitly as their first argument.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ForbiddenError, UnauthorizedError } from "../../lib/tenancy/errors.ts";

/** Exact permission codes from prisma/rbac-catalog.json (module "platform"). */
export const PLATFORM_CONSOLE_ACCESS = "platform.console.access";
export const PLATFORM_TENANTS_VIEW = "platform.tenants.view";
export const PLATFORM_TENANTS_MANAGE = "platform.tenants.manage";

/** The full MVP platform permission set - granted as one console role. */
export const PLATFORM_PERMISSIONS: readonly string[] = [
  PLATFORM_CONSOLE_ACCESS,
  PLATFORM_TENANTS_VIEW,
  PLATFORM_TENANTS_MANAGE,
];

export interface PlatformContext {
  /** Authenticated platform administrator user id. */
  userId: string;
  /** platform.* permission codes (all three in the MVP single console role). */
  permissions: Set<string>;
  /** Optional request metadata for the audit trail. */
  ipAddress?: string;
  userAgent?: string;
}

const storage = new AsyncLocalStorage<PlatformContext>();

/** Run `fn` with a bound platform context; everything it awaits inherits it. */
export function runInPlatformContext<T>(ctx: PlatformContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

/** Server-component path: pin the platform context for the whole request. */
export function enterWithPlatformContext(ctx: PlatformContext): void {
  storage.enterWith(ctx);
}

/** Inside a request: throws when called outside a resolved platform context. */
export function getPlatformContext(): PlatformContext {
  const ctx = storage.getStore();
  if (!ctx) {
    throw new UnauthorizedError("No platform context - resolve it before calling platform services");
  }
  return ctx;
}

/** For code paths that may legitimately run without a context (system jobs). */
export function tryGetPlatformContext(): PlatformContext | undefined {
  return storage.getStore();
}

/**
 * Minimal reader over Prisma so the resolver is unit-testable without a
 * database. In the app, implement it with PrismaClient (see CONTRACT wiring).
 * It is the base of the module's full PlatformDb port in service.ts.
 */
export interface PlatformReader {
  findPlatformUser(userId: string): Promise<{ id: string; isPlatformAdmin: boolean; status: string } | null>;
}

/**
 * Resolve the platform console context from the authenticated user. There is
 * no tenant selection here - the console is above tenants by design.
 *
 * Rejected with ForbiddenError code PLATFORM_FORBIDDEN when:
 *   - the user does not exist, or
 *   - the user is not a platform administrator (User.isPlatformAdmin false), or
 *   - the user's account status is not ACTIVE.
 */
export async function resolvePlatformContext(
  db: PlatformReader,
  request: { userId: string; ip?: string; ua?: string },
): Promise<PlatformContext> {
  const user = await db.findPlatformUser(request.userId);
  if (!user || !user.isPlatformAdmin) {
    throw new ForbiddenError("platform console access", "PLATFORM_FORBIDDEN");
  }
  if (user.status !== "ACTIVE") {
    throw new ForbiddenError("platform console access", "PLATFORM_FORBIDDEN");
  }
  return {
    userId: user.id,
    permissions: new Set(PLATFORM_PERMISSIONS),
    ipAddress: request.ip,
    userAgent: request.ua,
  };
}

/**
 * Gate every platform service operation behind its catalog permission code.
 * Two checks, both required:
 *   1. platform.console.access - the operation must run from the console at
 *      all (defense in depth: a context carrying platform.tenants.manage but
 *      missing console access is still blocked from every operation);
 *   2. the operation's own code (platform.tenants.view / .manage).
 * Missing codes raise ForbiddenError with the default PERMISSION_DENIED code.
 */
export function requirePlatformPermission(ctx: PlatformContext, permission: string): void {
  if (!ctx.permissions.has(PLATFORM_CONSOLE_ACCESS)) {
    throw new ForbiddenError("Missing permission: platform.console.access");
  }
  if (!ctx.permissions.has(permission)) {
    throw new ForbiddenError(`Missing permission: ${permission}`);
  }
}

/**
 * Next.js route-handler wiring (reference - lives in the app, not here).
 * NOTE: platform routes resolve the PLATFORM context, never the tenant one:
 *
 *   const session = await auth();                       // Auth.js session
 *   const ctx = await resolvePlatformContext(prismaAdapter, {
 *     userId: session.user.id,
 *     ip: req.headers.get("x-forwarded-for") ?? undefined,
 *     ua: req.headers.get("user-agent") ?? undefined,
 *   });
 *   return runInPlatformContext(ctx, () => handler(req));
 */
