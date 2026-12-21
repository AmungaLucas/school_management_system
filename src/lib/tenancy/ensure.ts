/**
 * SchoolManSys - server-component context resolution (page layer).
 *
 * Route handlers wrap themselves in withTenant/withPlatform (ALS run()), but
 * server-component PAGES have no wrapper - they call getTenantContext()
 * directly, which throws when the store is empty. ensureTenantContext() and
 * ensurePlatformContext() self-resolve from the Auth.js session and the
 * request headers, then pin the result with ALS enterWith so every later
 * getTenantContext()/service call in the same request sees it.
 *
 * Tenant selection (mirrors tenant-from-request.ts precedence):
 *   1. existing ALS store (route-handler paths)
 *   2. host subdomain ({slug}.schoolman.sys)
 *   3. the caller's single ACTIVE SchoolMembership (single-school hosts,
 *      e.g. the sslip.io deployment host) - multiple memberships require the
 *      school's own host (multi-tenant picker is post-MVP)
 *   4. activated guardians (no staff membership) resolve via Guardian.userId
 *      with a parent-portal context; the portal services scope every query
 *      to the GuardianLink themselves.
 */
import { headers } from "next/headers";
import { auth } from "../../auth.ts";
import { prisma } from "../prisma.ts";
import { buildPrismaAdapter } from "../../adapters/prisma-adapter.ts";
import { tenantFromRequest } from "../tenant-from-request.ts";
import {
  enterWithTenantContext,
  resolveTenantContext,
  tryGetTenantContext,
  type TenantContext,
} from "./tenant-context.ts";
import { ForbiddenError, UnauthorizedError } from "./errors.ts";
import {
  enterWithPlatformContext,
  resolvePlatformContext,
  tryGetPlatformContext,
  type PlatformContext,
} from "../../modules/platform/context.ts";

const adapter = buildPrismaAdapter(prisma);

export async function ensureTenantContext(): Promise<TenantContext> {
  const existing = tryGetTenantContext();
  if (existing) return existing;

  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) throw new UnauthorizedError("Authentication required");

  const h = await headers();
  const host = h.get("host") ?? "";
  const slug = tenantFromRequest(
    { headers: h, url: `https://${host}` },
    { allowHeader: false, allowQuery: false },
  );

  let tenantId = slug;
  if (!tenantId) {
    const memberships = await prisma.schoolMembership.findMany({
      where: { userId, status: "ACTIVE" },
      select: { tenantId: true },
      take: 2,
    });
    if (memberships.length === 1) {
      tenantId = memberships[0]!.tenantId;
    } else if (memberships.length > 1) {
      throw new ForbiddenError(
        "Multiple schools - open the host of the school you want to work in",
        "TENANT_UNSELECTED",
      );
    } else {
      // Not staff: activated guardian (parent portal) resolves via Guardian.
      const guardian = await prisma.guardian.findFirst({
        where: { userId },
        select: { tenantId: true, schoolId: true },
      });
      if (!guardian) {
        throw new ForbiddenError("No school membership", "NO_MEMBERSHIP");
      }
      const ctx: TenantContext = {
        userId,
        tenantId: guardian.tenantId,
        schoolId: guardian.schoolId,
        membershipId: "",
        membershipStatus: "ACTIVE",
        roleCodes: ["guardian"],
        permissions: new Set<string>(),
        ipAddress: h.get("x-forwarded-for") ?? undefined,
        userAgent: h.get("user-agent") ?? undefined,
      };
      enterWithTenantContext(ctx);
      return ctx;
    }
  }

  const ctx = await resolveTenantContext(adapter, {
    userId,
    tenantId,
    ipAddress: h.get("x-forwarded-for") ?? undefined,
    userAgent: h.get("user-agent") ?? undefined,
  });
  enterWithTenantContext(ctx);
  return ctx;
}

export async function ensurePlatformContext(): Promise<PlatformContext> {
  const existing = tryGetPlatformContext();
  if (existing) return existing;

  const session = await auth();
  const userId = session?.user?.id;
  if (!userId) throw new UnauthorizedError("Authentication required");

  const h = await headers();
  const ctx = await resolvePlatformContext(adapter, {
    userId,
    ip: h.get("x-forwarded-for") ?? undefined,
    ua: h.get("user-agent") ?? undefined,
  });
  enterWithPlatformContext(ctx);
  return ctx;
}
