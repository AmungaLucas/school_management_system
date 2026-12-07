/**
 * SchoolManSys - permission guard and tenant assertion helpers (Document 04
 * §2.3-§2.4). The first line of every service function is a guard call; the
 * second, where a specific resource is addressed, is a tenant assertion.
 */
import { CrossTenantAccessError, ForbiddenError } from "./errors.ts";
import { getTenantContext, type TenantContext } from "./tenant-context.ts";

/** True when the context carries the exact permission code. */
export function hasPermission(ctx: TenantContext, permission: string): boolean {
  return ctx.permissions.has(permission);
}

/** Gate every service operation behind its catalog permission code. */
export function requirePermission(ctx: TenantContext, permission: string): void {
  if (!hasPermission(ctx, permission)) {
    throw new ForbiddenError(`Missing permission: ${permission}`);
  }
}

/**
 * Assert a fetched resource belongs to the context's tenant. Call it on EVERY
 * read-by-id and write-by-id path - this is the anti-IDOR backstop even when
 * list queries are already tenant-scoped.
 */
export function assertSameTenant(ctx: TenantContext, resourceTenantId: string): void {
  if (resourceTenantId !== ctx.tenantId) {
    throw new CrossTenantAccessError();
  }
}

/** The tenant-scoped where clause every list/update/delete query must spread. */
export function scopedTenantWhere(ctx: TenantContext): { tenantId: string } {
  return { tenantId: ctx.tenantId };
}

/** Convenience: context + permission in one call for handler entry points. */
export function requireContext(permission?: string): TenantContext {
  const ctx = getTenantContext();
  if (permission) requirePermission(ctx, permission);
  return ctx;
}
