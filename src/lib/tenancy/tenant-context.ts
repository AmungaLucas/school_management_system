/**
 * SchoolManSys - tenant context (Documents 03 §2.7 and 04 §2.2).
 *
 * The request-scoped tenant context is the single source of truth for who is
 * acting, in which school, and with which permissions. Route handlers build it
 * once from the session (see wiring note at the bottom), then every service
 * call reads it through AsyncLocalStorage - no tenantId is ever taken from
 * client input or request bodies.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { ForbiddenError, MembershipInactiveError, NotFoundError, UnauthorizedError } from "./errors.ts";

export interface TenantContext {
  /** Authenticated platform user id. */
  userId: string;
  /** The tenant (school group) the request operates on. */
  tenantId: string;
  /** The tenant's school; single-school release derives it from the tenant. */
  schoolId: string;
  /** SchoolMembership row backing this context. */
  membershipId: string;
  membershipStatus: string;
  /** Role codes resolved from MembershipRole rows. */
  roleCodes: string[];
  /** Permission codes resolved from RolePermission rows. */
  permissions: Set<string>;
  /**
   * Staff row linked to this user in the tenant (schema-gap closure:
   * recordedByStaffId / takenByStaffId / issuedByStaffId bridging).
   * resolveTenantContext does NOT populate it — the adapter resolves
   * membership→staff after context resolution and assigns it before the
   * handler runs (see src/adapters/route-handlers.md, "Staff-id bridging").
   * Null when the user has no staff record.
   */
  staffId?: string | null;
  /** Optional request metadata for the audit trail. */
  ipAddress?: string;
  userAgent?: string;
}

const storage = new AsyncLocalStorage<TenantContext>();

/** Run `fn` with a bound tenant context; everything it awaits inherits it. */
export function runInTenantContext<T>(ctx: TenantContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(ctx, fn);
}

/** Server-component path: pin the context for the REST of the request. */
export function enterWithTenantContext(ctx: TenantContext): void {
  storage.enterWith(ctx);
}

/** Inside a request: throws when called outside a built context. */
export function getTenantContext(): TenantContext {
  const ctx = storage.getStore();
  if (!ctx) {
    throw new UnauthorizedError("No tenant context - resolve it before calling services");
  }
  return ctx;
}

/** For code paths that may legitimately run without a context (system jobs). */
export function tryGetTenantContext(): TenantContext | undefined {
  return storage.getStore();
}

/**
 * Minimal reader over Prisma so the resolver is unit-testable without a
 * database. In the app, implement it with PrismaClient (see CONTRACT wiring).
 */
export interface MembershipReader {
  findTenant(tenantId: string): Promise<{ id: string; status: string } | null>;
  findActiveSchool(tenantId: string): Promise<{ id: string } | null>;
  findMembership(userId: string, tenantId: string): Promise<{ id: string; status: string } | null>;
  listRoleCodes(membershipId: string): Promise<string[]>;
  listPermissionCodes(membershipId: string): Promise<string[]>;
}

/**
 * Resolve the request's tenant context from the authenticated user and the
 * selected tenant. Selection comes from the subdomain or an explicit tenant
 * switch - never from a client-supplied tenantId in a payload.
 */
export async function resolveTenantContext(
  db: MembershipReader,
  request: { userId: string; tenantId: string; ipAddress?: string; userAgent?: string },
): Promise<TenantContext> {
  const tenant = await db.findTenant(request.tenantId);
  if (!tenant || tenant.status === "ARCHIVED") {
    throw new NotFoundError("School");
  }
  if (tenant.status === "SUSPENDED") {
    throw new ForbiddenError("This school is suspended", "TENANT_SUSPENDED");
  }

  const membership = await db.findMembership(request.userId, request.tenantId);
  if (!membership) {
    throw new ForbiddenError("You are not a member of this school", "NO_MEMBERSHIP");
  }
  if (membership.status !== "ACTIVE") {
    throw new MembershipInactiveError(membership.status);
  }

  const school = await db.findActiveSchool(request.tenantId);
  if (!school) {
    throw new NotFoundError("School");
  }

  const [roleCodes, permissions] = await Promise.all([
    db.listRoleCodes(membership.id),
    db.listPermissionCodes(membership.id),
  ]);

  return {
    userId: request.userId,
    tenantId: tenant.id,
    schoolId: school.id,
    membershipId: membership.id,
    membershipStatus: membership.status,
    roleCodes,
    permissions: new Set(permissions),
    ipAddress: request.ipAddress,
    userAgent: request.userAgent,
  };
}

/**
 * Next.js route-handler wiring (reference - lives in the app, not here):
 *
 *   const session = await auth();                       // Auth.js session
 *   const tenantId = resolveTenantFromRequest(req);     // subdomain or ?tenant
 *   const ctx = await resolveTenantContext(prismaAdapter, {
 *     userId: session.user.id, tenantId,
 *     ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
 *     userAgent: req.headers.get("user-agent") ?? undefined,
 *   });
 *   return runInTenantContext(ctx, () => handler(req));
 */
