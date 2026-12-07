/**
 * SchoolManSys - platform service: tenant provisioning and lifecycle.
 *
 * ┌─────────────────────────────── PLATFORM EXCEPTION ────────────────────────┐
 * │ This module operates ACROSS tenants BY DESIGN - it is the ONE legitimate │
 * │ exception to tenant scoping in SchoolManSys. Its functions deliberately   │
 * │ DO NOT call assertSameTenant / scopedTenantWhere and do not take a        │
 * │ TenantContext. The guard instead is the platform.* permission catalog     │
 * │ (prisma/rbac-catalog.json) checked from a PlatformContext via             │
 * │ requirePlatformPermission (see context.ts). Tenant ids come from the      │
 * │ validated input/URL, never assumed from a session tenant.                 │
 * └───────────────────────────────────────────────────────────────────────────┘
 *
 * Every function follows the module contract:
 *   1. requirePlatformPermission (platform.tenants.view or platform.tenants.manage)
 *   2. validate input (pure validators)
 *   3. NO assertSameTenant - cross-tenant by design (see the exception box)
 *   4. write a platform audit entry for state changes
 *      (AuditLog.tenantId nullable: platform-wide entries write null; the
 *      entries below target a tenant and carry its id).
 *
 * Database access goes through the PlatformDb interface so the service is
 * unit-testable with an in-memory mock and, in the app, implemented with
 * PrismaClient. Row shapes mirror prisma/schema.prisma models 1:1.
 */
import { ConflictError, NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";
import { requirePlatformPermission, type PlatformContext, type PlatformReader } from "./context.ts";
import {
  validateProvisionTenantInput,
  validateTenantActionInput,
  type ProvisionTenantInput,
  type SubscriptionPlanCode,
  type TenantStatusCode,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export type TenantStatus = TenantStatusCode;

export interface TenantRow {
  id: string;
  name: string;
  slug: string;
  status: TenantStatus;
  contactName?: string | null;
  contactPhone?: string | null;
  contactEmail?: string | null;
  provisionedAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TenantDomainRow {
  id: string;
  tenantId: string;
  domain: string;
  isPrimary: boolean;
  verifiedAt?: Date | null;
  createdAt: Date;
}

export interface SchoolRow {
  id: string;
  tenantId: string;
  name: string;
  moeRegistrationNumber?: string | null;
  postalAddress?: string | null;
  town?: string | null;
  county?: string | null;
  phone?: string | null;
  email?: string | null;
  logoUrl?: string | null;
  timezone: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface CampusRow {
  id: string;
  tenantId: string;
  schoolId: string;
  name: string;
  code: string;
  address?: string | null;
  isMain: boolean;
}

export type SubscriptionPlanRow = SubscriptionPlanCode;

export interface SubscriptionRow {
  id: string;
  tenantId: string;
  plan: SubscriptionPlanRow;
  status: "TRIALING" | "ACTIVE" | "PAST_DUE" | "CANCELLED";
  currentPeriodStart?: Date | null;
  currentPeriodEnd?: Date | null;
  notes?: string | null;
}

/** Write shape for AuditLog (tenantId nullable - platform-wide entries write null). */
export interface PlatformAuditEntry {
  tenantId: string | null;
  actorUserId: string | null;
  action: string;
  entityType: string;
  entityId?: string;
  beforeData?: unknown;
  afterData?: unknown;
  ipAddress?: string;
  userAgent?: string;
}

export interface TenantOverview {
  tenant: TenantRow;
  domains: TenantDomainRow[];
  schools: SchoolRow[];
  subscription: SubscriptionRow | null;
  membershipCount: number;
  learnerCount: number;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

/** Payload handed to the adapter for the ONE provisioning transaction. */
export interface ProvisionPayload {
  tenant: { name: string; slug: string; status: "PROVISIONING"; contactName: null; contactPhone: null; contactEmail: null };
  domain: { domain: string; isPrimary: true; verifiedAt: null };
  school: { name: string; county: string | null; town: string | null; timezone: string };
  campus: { name: string; code: string; address: null; isMain: true };
  subscription: { plan: SubscriptionPlanCode; status: "TRIALING" | "ACTIVE"; currentPeriodStart: Date; currentPeriodEnd: null };
}

export interface ProvisionResult {
  tenant: TenantRow;
  domain: TenantDomainRow;
  school: SchoolRow;
  campus: CampusRow;
  subscription: SubscriptionRow;
}

export interface PlatformDb extends PlatformReader {
  findTenantBySlug(slug: string): Promise<TenantRow | null>;
  findTenantByDomain(domain: string): Promise<TenantDomainRow | null>;
  /**
   * The single provisioning write. The Prisma adapter wraps ALL five inserts
   * (Tenant, TenantDomain, School, Campus, Subscription) plus the final tenant
   * activation (status PROVISIONING → ACTIVE, provisionedAt set) in
   * prisma.$transaction - either the whole tenant exists or nothing does. The
   * in-memory mock applies the writes sequentially and flips the tenant to
   * ACTIVE at the end to mirror that activation.
   */
  provisionTenantData(payload: ProvisionPayload): Promise<ProvisionResult>;
  listTenants(where: { status?: string; search?: string; skip: number; take: number }): Promise<{ rows: TenantRow[]; total: number }>;
  getTenantOverview(tenantId: string): Promise<TenantOverview | null>;
  findTenantById(id: string): Promise<TenantRow | null>;
  updateTenantStatus(id: string, status: TenantStatus): Promise<void>;
  writePlatformAudit(entry: PlatformAuditEntry): Promise<void>;
}

// ── Service operations ───────────────────────────────────────────────────────

/**
 * [PLATFORM EXCEPTION] Cross-tenant BY DESIGN: provisions a brand-new tenant
 * (plus its primary domain, first school, main campus and subscription) which
 * by definition cannot belong to any existing context tenant. Guard:
 * platform.console.access + platform.tenants.manage from PlatformContext.
 *
 * Slug and domain are globally unique (Tenant.slug @unique,
 * TenantDomain.domain @unique) - pre-checked here for friendly 409s, backed by
 * the schema constraints as the final backstop inside the transaction.
 */
export async function provisionTenant(
  ctx: PlatformContext,
  db: PlatformDb,
  input: ProvisionTenantInput,
): Promise<ProvisionResult> {
  requirePlatformPermission(ctx, "platform.tenants.manage");

  const validation = validateProvisionTenantInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const slugClash = await db.findTenantBySlug(data.slug);
  if (slugClash) throw new ConflictError(`Tenant slug "${data.slug}" is already in use`);

  const domainClash = await db.findTenantByDomain(data.domain);
  if (domainClash) throw new ConflictError(`Domain "${data.domain}" is already in use`);

  const result = await db.provisionTenantData({
    tenant: { name: data.tenantName, slug: data.slug, status: "PROVISIONING", contactName: null, contactPhone: null, contactEmail: null },
    domain: { domain: data.domain, isPrimary: true, verifiedAt: null },
    school: { name: data.schoolName, county: data.county ?? null, town: data.town ?? null, timezone: "Africa/Nairobi" },
    campus: { name: data.campusName, code: data.campusCode, address: null, isMain: true },
    subscription: {
      plan: data.plan,
      status: data.plan === "PILOT" ? "TRIALING" : "ACTIVE",
      currentPeriodStart: new Date(),
      currentPeriodEnd: null,
    },
  });

  // Names/identifiers only - never secrets (AuditLog rule, Document 22 §23).
  await db.writePlatformAudit({
    tenantId: result.tenant.id,
    actorUserId: ctx.userId,
    action: "platform.tenant_provisioned",
    entityType: "Tenant",
    entityId: result.tenant.id,
    afterData: {
      tenantName: data.tenantName,
      slug: data.slug,
      domain: data.domain,
      schoolName: data.schoolName,
      campusName: data.campusName,
      campusCode: data.campusCode,
      plan: data.plan,
      subscriptionStatus: result.subscription.status,
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return result;
}

/**
 * [PLATFORM EXCEPTION] Cross-tenant BY DESIGN: lists tenants from every
 * tenant in the platform. Guard: platform.console.access +
 * platform.tenants.view. No tenant scoping is applied - that is the point of
 * the console list screen.
 */
export async function listTenants(
  ctx: PlatformContext,
  db: PlatformDb,
  filter: { status?: TenantStatus; search?: string; page?: number; pageSize?: number },
): Promise<{ rows: TenantRow[]; total: number; page: number; pageSize: number }> {
  requirePlatformPermission(ctx, "platform.tenants.view");
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const result = await db.listTenants({
    status: filter.status,
    search: filter.search?.trim() || undefined,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows, total: result.total, page, pageSize };
}

/**
 * [PLATFORM EXCEPTION] Cross-tenant BY DESIGN: reads one tenant's full
 * overview (domains, schools, subscription, membership/learner counts)
 * regardless of which tenant the operator normally belongs to. Guard:
 * platform.console.access + platform.tenants.view.
 */
export async function tenantOverview(
  ctx: PlatformContext,
  db: PlatformDb,
  tenantId: string,
): Promise<TenantOverview> {
  requirePlatformPermission(ctx, "platform.tenants.view");
  const overview = await db.getTenantOverview(tenantId);
  if (!overview) throw new NotFoundError("Tenant");
  return overview;
}

/**
 * Allowed tenant status transitions. ARCHIVED is terminal - no transition out.
 * NOTE (CONTRACT): suspending/archiving a tenant is what makes
 * resolveTenantContext (src/lib/tenancy/tenant-context.ts) reject tenant-side
 * logins with TENANT_SUSPENDED / NOT_FOUND. This service only flips the flag;
 * the tenancy layer already enforces the rest.
 */
const ALLOWED_TRANSITIONS: ReadonlyArray<readonly [TenantStatus, TenantStatus]> = [
  ["ACTIVE", "SUSPENDED"],
  ["SUSPENDED", "ACTIVE"],
  ["ACTIVE", "ARCHIVED"],
  ["SUSPENDED", "ARCHIVED"],
];

const AUDIT_ACTION_BY_STATUS: Record<"ACTIVE" | "SUSPENDED" | "ARCHIVED", string> = {
  ACTIVE: "platform.tenant_reactivated",
  SUSPENDED: "platform.tenant_suspended",
  ARCHIVED: "platform.tenant_archived",
};

/**
 * [PLATFORM EXCEPTION] Cross-tenant BY DESIGN: changes the lifecycle status of
 * ANY tenant. Guard: platform.console.access + platform.tenants.manage.
 *
 * Business rules (documented decisions):
 *   - A reason is REQUIRED when suspending or archiving (validated here because
 *     the rule depends on the target status, not the raw payload).
 *   - Transitions: ACTIVE→SUSPENDED, SUSPENDED→ACTIVE (reactivate),
 *     ACTIVE|SUSPENDED→ARCHIVED. ARCHIVED is terminal → ConflictError on any
 *     further change; every other pair (e.g. PROVISIONING→ACTIVE from this
 *     endpoint, ACTIVE→ACTIVE) → ConflictError.
 */
export async function setTenantStatus(
  ctx: PlatformContext,
  db: PlatformDb,
  input: { tenantId: string; status: TenantStatus; reason?: string },
): Promise<{ id: string; name: string; slug: string; previousStatus: TenantStatus; status: TenantStatus }> {
  requirePlatformPermission(ctx, "platform.tenants.manage");

  const validation = validateTenantActionInput({ tenantId: input.tenantId, reason: input.reason });
  const errors = validation.ok ? [] : [...validation.errors];
  if (!["ACTIVE", "SUSPENDED", "ARCHIVED"].includes(input.status)) {
    errors.push({ field: "status", message: "Status must be one of: ACTIVE, SUSPENDED, ARCHIVED" });
  }
  // Reason is mandatory for destructive transitions (suspend / archive).
  if (["SUSPENDED", "ARCHIVED"].includes(input.status) && !(input.reason ?? "").trim()) {
    errors.push({ field: "reason", message: "A reason is required when suspending or archiving a tenant" });
  }
  if (errors.length > 0) throw new ValidationError(errors);
  const action = validation.ok ? validation.value : null;

  const tenant = await db.findTenantById(action!.tenantId);
  if (!tenant) throw new NotFoundError("Tenant");

  if (tenant.status === "ARCHIVED") {
    throw new ConflictError("Tenant is archived - archived tenants are terminal and cannot change status");
  }
  const allowed = ALLOWED_TRANSITIONS.some(([from, to]) => from === tenant.status && to === input.status);
  if (!allowed) {
    throw new ConflictError(`Cannot transition tenant from ${tenant.status} to ${input.status}`);
  }

  await db.updateTenantStatus(tenant.id, input.status);

  await db.writePlatformAudit({
    tenantId: tenant.id,
    actorUserId: ctx.userId,
    action: AUDIT_ACTION_BY_STATUS[input.status as "ACTIVE" | "SUSPENDED" | "ARCHIVED"],
    entityType: "Tenant",
    entityId: tenant.id,
    beforeData: { status: tenant.status, name: tenant.name, slug: tenant.slug },
    afterData: { status: input.status, reason: action!.reason ?? null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { id: tenant.id, name: tenant.name, slug: tenant.slug, previousStatus: tenant.status, status: input.status };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makePlatformService(ctxProvider: () => PlatformContext, db: PlatformDb) {
  return {
    provision: (input: ProvisionTenantInput) => provisionTenant(ctxProvider(), db, input),
    list: (filter: Parameters<typeof listTenants>[2]) => listTenants(ctxProvider(), db, filter),
    overview: (tenantId: string) => tenantOverview(ctxProvider(), db, tenantId),
    setStatus: (input: { tenantId: string; status: TenantStatus; reason?: string }) =>
      setTenantStatus(ctxProvider(), db, input),
  };
}
