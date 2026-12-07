/**
 * SchoolManSys - platform service unit tests with an in-memory PlatformDb
 * (the mock doubles as the adapter contract documented in CONTRACT.md:
 * provisionTenantData applies the five writes sequentially and flips the
 * tenant to ACTIVE at the end, mirroring the prisma.$transaction activation).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/platform.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from "../../src/lib/tenancy/errors.ts";
import {
  PLATFORM_CONSOLE_ACCESS,
  PLATFORM_TENANTS_MANAGE,
  PLATFORM_TENANTS_VIEW,
  getPlatformContext,
  resolvePlatformContext,
  requirePlatformPermission,
  runInPlatformContext,
  type PlatformContext,
} from "../../src/modules/platform/context.ts";
import {
  listTenants,
  provisionTenant,
  setTenantStatus,
  tenantOverview,
  type PlatformDb,
} from "../../src/modules/platform/service.ts";
import { validateProvisionTenantInput, validateTenantActionInput } from "../../src/modules/platform/validators.ts";

// ── In-memory PlatformDb ─────────────────────────────────────────────────────

interface Store {
  users: Map<string, { id: string; isPlatformAdmin: boolean; status: string }>;
  tenants: Map<string, TenantRec>;
  tenantsBySlug: Map<string, TenantRec>;
  domains: TenantDomainRec[];
  domainsByDomain: Map<string, TenantDomainRec>;
  schools: SchoolRec[];
  campuses: CampusRec[];
  subscriptions: Map<string, SubscriptionRec>;
  membershipCounts: Map<string, number>;
  learnerCounts: Map<string, number>;
  audit: Array<{ tenantId: string | null; actorUserId: string | null; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown }>;
}

type TenantRec = { id: string; name: string; slug: string; status: string; contactName?: string | null; contactPhone?: string | null; contactEmail?: string | null; provisionedAt?: Date | null; createdAt: Date; updatedAt: Date };
type TenantDomainRec = { id: string; tenantId: string; domain: string; isPrimary: boolean; verifiedAt?: Date | null; createdAt: Date };
type SchoolRec = { id: string; tenantId: string; name: string; timezone: string; county?: string | null; town?: string | null };
type CampusRec = { id: string; tenantId: string; schoolId: string; name: string; code: string; isMain: boolean };
type SubscriptionRec = { id: string; tenantId: string; plan: string; status: string; currentPeriodStart?: Date | null; currentPeriodEnd?: Date | null };

function makeStore(): Store {
  return {
    users: new Map([
      ["usr_platform", { id: "usr_platform", isPlatformAdmin: true, status: "ACTIVE" }],
      ["usr_staff", { id: "usr_staff", isPlatformAdmin: false, status: "ACTIVE" }],
      ["usr_suspended", { id: "usr_suspended", isPlatformAdmin: true, status: "SUSPENDED" }],
      ["usr_pending", { id: "usr_pending", isPlatformAdmin: true, status: "PENDING_ACTIVATION" }],
    ]),
    tenants: new Map(),
    tenantsBySlug: new Map(),
    domains: [],
    domainsByDomain: new Map(),
    schools: [],
    campuses: [],
    subscriptions: new Map(),
    membershipCounts: new Map(),
    learnerCounts: new Map(),
    audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): PlatformDb {
  const nextId = () => `id_${String(++seq).padStart(4, "0")}`;
  return {
    async findPlatformUser(userId) {
      const u = store.users.get(userId);
      return u ? { id: u.id, isPlatformAdmin: u.isPlatformAdmin, status: u.status } : null;
    },
    async findTenantBySlug(slug) {
      const t = store.tenantsBySlug.get(slug);
      return t ? { ...t } : null;
    },
    async findTenantByDomain(domain) {
      const d = store.domainsByDomain.get(domain);
      return d ? { ...d } : null;
    },
    async provisionTenantData(payload) {
      // Mirror the schema's @unique constraints as the in-transaction backstop.
      if (store.tenantsBySlug.has(payload.tenant.slug)) throw new Error("UNIQUE_VIOLATION: tenants.slug");
      if (store.domainsByDomain.has(payload.domain.domain)) throw new Error("UNIQUE_VIOLATION: tenant_domains.domain");
      const now = new Date();
      const tenantId = nextId();
      const schoolId = nextId();
      const tenant: TenantRec = {
        id: tenantId, name: payload.tenant.name, slug: payload.tenant.slug, status: payload.tenant.status,
        contactName: null, contactPhone: null, contactEmail: null, provisionedAt: null, createdAt: now, updatedAt: now,
      };
      const domain: TenantDomainRec = { id: nextId(), tenantId, domain: payload.domain.domain, isPrimary: true, verifiedAt: null, createdAt: now };
      const school: SchoolRec = { id: schoolId, tenantId, name: payload.school.name, timezone: payload.school.timezone, county: payload.school.county, town: payload.school.town };
      const campus: CampusRec = { id: nextId(), tenantId, schoolId, name: payload.campus.name, code: payload.campus.code, isMain: true };
      const subscription: SubscriptionRec = { id: nextId(), tenantId, plan: payload.subscription.plan, status: payload.subscription.status, currentPeriodStart: payload.subscription.currentPeriodStart, currentPeriodEnd: null };
      // The real adapter runs these five inserts inside prisma.$transaction;
      // the mock applies them sequentially ...
      store.tenants.set(tenantId, tenant);
      store.tenantsBySlug.set(tenant.slug, tenant);
      store.domains.push(domain);
      store.domainsByDomain.set(domain.domain, domain);
      store.schools.push(school);
      store.campuses.push(campus);
      store.subscriptions.set(tenantId, subscription);
      // ... and mirrors the closing activation statement: PROVISIONING → ACTIVE.
      tenant.status = "ACTIVE";
      tenant.provisionedAt = now;
      return { tenant: { ...tenant }, domain: { ...domain }, school: { ...school }, campus: { ...campus }, subscription: { ...subscription } };
    },
    async listTenants(where) {
      const search = where.search?.toLowerCase();
      const matched = [...store.tenants.values()]
        .filter((t) => !where.status || t.status === where.status)
        .filter((t) => !search || `${t.name} ${t.slug}`.toLowerCase().includes(search));
      return { rows: matched.slice(where.skip, where.skip + where.take).map((t) => ({ ...t })), total: matched.length };
    },
    async getTenantOverview(tenantId) {
      const tenant = store.tenants.get(tenantId);
      if (!tenant) return null;
      const sub = store.subscriptions.get(tenantId);
      return {
        tenant: { ...tenant },
        domains: store.domains.filter((d) => d.tenantId === tenantId).map((d) => ({ ...d })),
        schools: store.schools.filter((s) => s.tenantId === tenantId).map((s) => ({ ...s })),
        subscription: sub ? { ...sub } : null,
        membershipCount: store.membershipCounts.get(tenantId) ?? 0,
        learnerCount: store.learnerCounts.get(tenantId) ?? 0,
      };
    },
    async findTenantById(id) {
      const t = store.tenants.get(id);
      return t ? { ...t } : null;
    },
    async updateTenantStatus(id, status) {
      const t = store.tenants.get(id);
      if (t) {
        t.status = status;
        t.updatedAt = new Date();
      }
    },
    async writePlatformAudit(entry) {
      store.audit.push({ ...entry });
    },
  };
}

function buildContext(overrides: Partial<PlatformContext> = {}): PlatformContext {
  return {
    userId: "usr_platform",
    permissions: new Set([PLATFORM_CONSOLE_ACCESS, PLATFORM_TENANTS_VIEW, PLATFORM_TENANTS_MANAGE]),
    ipAddress: "41.90.0.10",
    userAgent: "platform-console-agent",
    ...overrides,
  };
}

const baseInput = {
  tenantName: "Mara Education Group",
  slug: "mara-edu",
  domain: "app.maraedu.ac.ke",
  schoolName: "Mara Primary School",
  county: "Narok",
  town: "Mara Town",
};

async function provisionTestTenant(db: PlatformDb, ctx: PlatformContext, slug: string, domain: string) {
  return provisionTenant(ctx, db, { ...baseInput, tenantName: `Tenant ${slug}`, slug, domain, schoolName: `School of ${slug}` });
}

// ── resolvePlatformContext ───────────────────────────────────────────────────

test("resolvePlatformContext grants the three platform codes to an active admin", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = await resolvePlatformContext(db, { userId: "usr_platform", ip: "41.90.0.10", ua: "console-agent" });
  assert.equal(ctx.userId, "usr_platform");
  assert.deepEqual([...ctx.permissions].sort(), ["platform.console.access", "platform.tenants.manage", "platform.tenants.view"]);
  assert.equal(ctx.ipAddress, "41.90.0.10");
  assert.equal(ctx.userAgent, "console-agent");
});

test("resolvePlatformContext refuses unknown and non-admin users with PLATFORM_FORBIDDEN", async () => {
  const store = makeStore();
  const db = makeDb(store);
  for (const userId of ["usr_ghost", "usr_staff"]) {
    try {
      await resolvePlatformContext(db, { userId });
      assert.fail(`expected PLATFORM_FORBIDDEN for ${userId}`);
    } catch (e) {
      assert.ok(e instanceof ForbiddenError);
      assert.equal((e as ForbiddenError).code, "PLATFORM_FORBIDDEN");
      assert.equal((e as ForbiddenError).httpStatus, 403);
    }
  }
});

test("resolvePlatformContext refuses inactive platform admins", async () => {
  const store = makeStore();
  const db = makeDb(store);
  for (const userId of ["usr_suspended", "usr_pending"]) {
    await assert.rejects(
      () => resolvePlatformContext(db, { userId }),
      (e: unknown) => e instanceof ForbiddenError && (e as ForbiddenError).code === "PLATFORM_FORBIDDEN",
    );
  }
});

test("runInPlatformContext binds the context; getPlatformContext outside throws", async () => {
  assert.throws(() => getPlatformContext(), UnauthorizedError);
  const ctx = buildContext();
  await runInPlatformContext(ctx, async () => {
    assert.equal(getPlatformContext().userId, "usr_platform");
    requirePlatformPermission(getPlatformContext(), PLATFORM_TENANTS_MANAGE); // must not throw
  });
});

// ── provisionTenant ──────────────────────────────────────────────────────────

test("provisionTenant creates all five rows, activates the tenant and audits without secrets", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const result = await provisionTenant(ctx, db, baseInput);

  assert.equal(store.tenants.size, 1);
  assert.equal(store.domains.length, 1);
  assert.equal(store.schools.length, 1);
  assert.equal(store.campuses.length, 1);
  assert.equal(store.subscriptions.size, 1);

  // The adapter's transaction ends with the activation statement.
  assert.equal(result.tenant.status, "ACTIVE");
  assert.ok(result.tenant.provisionedAt instanceof Date);
  assert.equal(result.tenant.name, "Mara Education Group");
  assert.equal(result.domain.tenantId, result.tenant.id);
  assert.equal(result.domain.isPrimary, true);
  assert.equal(result.domain.verifiedAt, null);
  assert.equal(result.school.tenantId, result.tenant.id);
  assert.equal(result.campus.schoolId, result.school.id);
  assert.equal(result.campus.isMain, true);
  assert.equal(result.subscription.plan, "PILOT");
  assert.equal(result.subscription.status, "TRIALING");
  assert.ok(result.subscription.currentPeriodStart instanceof Date);

  assert.equal(store.audit.length, 1);
  const audit = store.audit[0]!;
  assert.equal(audit.action, "platform.tenant_provisioned");
  assert.equal(audit.entityType, "Tenant");
  assert.equal(audit.entityId, result.tenant.id);
  assert.equal(audit.tenantId, result.tenant.id);
  assert.equal(audit.actorUserId, "usr_platform");
  const after = audit.afterData as Record<string, unknown>;
  assert.equal(after.slug, "mara-edu");
  assert.equal(after.domain, "app.maraedu.ac.ke");
  assert.equal(after.plan, "PILOT");
  const serialized = JSON.stringify(audit.afterData).toLowerCase();
  assert.ok(!serialized.includes("password") && !serialized.includes("token") && !serialized.includes("secret"));
});

test("provisionTenant applies campus defaults and a non-PILOT plan starts ACTIVE", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const result = await provisionTenant(buildContext(), db, {
    tenantName: "Blue Hills Academy", slug: "blue-hills", domain: "app.bluehills.ac.ke", schoolName: "Blue Hills School", plan: "STARTER",
  });
  assert.equal(result.campus.name, "Main Campus");
  assert.equal(result.campus.code, "MAIN");
  assert.equal(result.subscription.plan, "STARTER");
  assert.equal(result.subscription.status, "ACTIVE");
});

test("duplicate slug conflicts and nothing is persisted for the clash", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  await provisionTestTenant(db, ctx, "mara-edu", "app.maraedu.ac.ke");

  await assert.rejects(
    () => provisionTenant(ctx, db, { ...baseInput, tenantName: "Mara Two", slug: "mara-edu", domain: "app.maratwo.ac.ke" }),
    ConflictError,
  );
  assert.equal(store.tenants.size, 1);
  assert.equal(store.audit.length, 1); // only the first provision was audited
});

test("duplicate domain conflicts regardless of slug", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  await provisionTestTenant(db, ctx, "mara-edu", "app.maraedu.ac.ke");

  await assert.rejects(
    () => provisionTenant(ctx, db, { ...baseInput, tenantName: "Mara Two", slug: "mara-two", domain: "app.maraedu.ac.ke" }),
    ConflictError,
  );
  assert.equal(store.tenants.size, 1);
  assert.equal(store.domains.length, 1);
});

test("invalid slug/domain are rejected with fieldErrors (422) before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const direct = validateProvisionTenantInput({ tenantName: "X", slug: "AB", domain: "not-a-domain", schoolName: "Y" });
  assert.equal(direct.ok, false);
  if (!direct.ok) {
    assert.ok(direct.errors.some((e) => e.field === "slug"));
    assert.ok(direct.errors.some((e) => e.field === "domain"));
  }

  try {
    await provisionTenant(buildContext(), db, { ...baseInput, slug: "ab", domain: "App.MaraEdu.ac.ke" });
    assert.fail("expected ValidationError");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    const fields = (e as ValidationError).fieldErrors?.map((f) => f.field);
    assert.ok(fields?.includes("slug"));
    assert.ok(fields?.includes("domain"));
  }
  assert.equal(store.tenants.size, 0);
  assert.equal(store.audit.length, 0);
});

test("provision without platform.tenants.manage is blocked before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set([PLATFORM_CONSOLE_ACCESS, PLATFORM_TENANTS_VIEW]) });

  await assert.rejects(() => provisionTenant(ctx, db, baseInput), ForbiddenError);
  assert.equal(store.tenants.size, 0);
  assert.equal(store.audit.length, 0);
});

test("provision with platform.tenants.manage but no platform.console.access is still blocked", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set([PLATFORM_TENANTS_MANAGE]) });

  try {
    await provisionTenant(ctx, db, baseInput);
    assert.fail("expected ForbiddenError");
  } catch (e) {
    assert.ok(e instanceof ForbiddenError);
    assert.equal((e as ForbiddenError).code, "PERMISSION_DENIED");
    assert.match((e as ForbiddenError).message, /platform\.console\.access/);
  }
  assert.equal(store.tenants.size, 0);
  assert.equal(store.audit.length, 0);
});

// ── setTenantStatus (lifecycle) ──────────────────────────────────────────────

test("suspending without a reason is a ValidationError", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const created = await provisionTestTenant(db, ctx, "mara-edu", "app.maraedu.ac.ke");

  const direct = validateTenantActionInput({ tenantId: "" });
  assert.equal(direct.ok, false);

  try {
    await setTenantStatus(ctx, db, { tenantId: created.tenant.id, status: "SUSPENDED" });
    assert.fail("expected ValidationError");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.equal((e as ValidationError).fieldErrors?.[0]?.field, "reason");
  }
  assert.equal(store.tenants.get(created.tenant.id)?.status, "ACTIVE"); // untouched
});

test("suspend then reactivate round trip writes before/after audits with reason", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const created = await provisionTestTenant(db, ctx, "mara-edu", "app.maraedu.ac.ke");

  const suspended = await setTenantStatus(ctx, db, {
    tenantId: created.tenant.id, status: "SUSPENDED", reason: "Invoice INV-2026-014 unpaid for 60 days",
  });
  assert.equal(suspended.previousStatus, "ACTIVE");
  assert.equal(suspended.status, "SUSPENDED");
  assert.equal(store.tenants.get(created.tenant.id)?.status, "SUSPENDED");

  const reactivated = await setTenantStatus(ctx, db, { tenantId: created.tenant.id, status: "ACTIVE" });
  assert.equal(reactivated.previousStatus, "SUSPENDED");
  assert.equal(reactivated.status, "ACTIVE");
  assert.equal(store.tenants.get(created.tenant.id)?.status, "ACTIVE");

  const actions = store.audit.map((a) => a.action);
  assert.deepEqual(actions, ["platform.tenant_provisioned", "platform.tenant_suspended", "platform.tenant_reactivated"]);
  const suspension = store.audit[1]!;
  assert.equal((suspension.beforeData as { status: string }).status, "ACTIVE");
  assert.equal((suspension.afterData as { status: string }).status, "SUSPENDED");
  assert.equal((suspension.afterData as { reason: string }).reason, "Invoice INV-2026-014 unpaid for 60 days");
  const reactivation = store.audit[2]!;
  assert.equal(reactivation.action, "platform.tenant_reactivated");
  assert.equal((reactivation.afterData as { reason: string | null }).reason, null);
});

test("archived tenants are terminal; every other invalid transition conflicts", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const t2 = await provisionTestTenant(db, ctx, "blue-hills", "app.bluehills.ac.ke");

  // ACTIVE → ARCHIVED is allowed ... once.
  const archived = await setTenantStatus(ctx, db, { tenantId: t2.tenant.id, status: "ARCHIVED", reason: "Contract ended" });
  assert.equal(archived.status, "ARCHIVED");
  assert.equal(store.tenants.get(t2.tenant.id)?.status, "ARCHIVED");

  // ... and ARCHIVED is terminal, in both directions.
  await assert.rejects(
    () => setTenantStatus(ctx, db, { tenantId: t2.tenant.id, status: "SUSPENDED", reason: "x" }),
    ConflictError,
  );
  await assert.rejects(
    () => setTenantStatus(ctx, db, { tenantId: t2.tenant.id, status: "ACTIVE" }),
    ConflictError,
  );

  // A no-op transition (ACTIVE → ACTIVE) is not in the table either.
  const t3 = await provisionTestTenant(db, ctx, "green-valley", "app.greenvalley.ac.ke");
  await assert.rejects(
    () => setTenantStatus(ctx, db, { tenantId: t3.tenant.id, status: "ACTIVE" }),
    ConflictError,
  );

  // SUSPENDED → ARCHIVED is allowed.
  await setTenantStatus(ctx, db, { tenantId: t3.tenant.id, status: "SUSPENDED", reason: "Offboarding review" });
  const lateArchive = await setTenantStatus(ctx, db, { tenantId: t3.tenant.id, status: "ARCHIVED", reason: "Contract ended" });
  assert.equal(lateArchive.previousStatus, "SUSPENDED");
  assert.equal(lateArchive.status, "ARCHIVED");
});

// ── listTenants / tenantOverview ─────────────────────────────────────────────

test("listTenants filters by status and paginates across all tenants", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const t1 = await provisionTestTenant(db, ctx, "mara-edu", "app.maraedu.ac.ke");
  await provisionTestTenant(db, ctx, "blue-hills", "app.bluehills.ac.ke");
  await provisionTestTenant(db, ctx, "green-valley", "app.greenvalley.ac.ke");
  await setTenantStatus(ctx, db, { tenantId: t1.tenant.id, status: "SUSPENDED", reason: "Trial abuse" });

  const all = await listTenants(ctx, db, {});
  assert.equal(all.total, 3);
  assert.equal(all.rows.length, 3);

  const active = await listTenants(ctx, db, { status: "ACTIVE" });
  assert.equal(active.total, 2);
  assert.ok(active.rows.every((t) => t.status === "ACTIVE"));

  const suspended = await listTenants(ctx, db, { status: "SUSPENDED" });
  assert.equal(suspended.total, 1);
  assert.equal(suspended.rows[0]?.slug, "mara-edu");

  const paged = await listTenants(ctx, db, { page: 2, pageSize: 2 });
  assert.equal(paged.page, 2);
  assert.equal(paged.rows.length, 1);

  await assert.rejects(
    () => listTenants(buildContext({ permissions: new Set([PLATFORM_TENANTS_MANAGE]) }), db, {}),
    ForbiddenError,
  );
});

test("tenantOverview returns tenant, domains, schools, subscription and counts; unknown id is NOT_FOUND", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const created = await provisionTestTenant(db, ctx, "mara-edu", "app.maraedu.ac.ke");
  store.membershipCounts.set(created.tenant.id, 12);
  store.learnerCounts.set(created.tenant.id, 340);

  const overview = await tenantOverview(ctx, db, created.tenant.id);
  assert.equal(overview.tenant.slug, "mara-edu");
  assert.equal(overview.domains.length, 1);
  assert.equal(overview.domains[0]?.domain, "app.maraedu.ac.ke");
  assert.equal(overview.schools.length, 1);
  assert.equal(overview.subscription?.plan, "PILOT");
  assert.equal(overview.membershipCount, 12);
  assert.equal(overview.learnerCount, 340);

  await assert.rejects(() => tenantOverview(ctx, db, "tnt_ghost"), NotFoundError);
  await assert.rejects(
    () => tenantOverview(buildContext({ permissions: new Set([PLATFORM_CONSOLE_ACCESS]) }), db, created.tenant.id),
    ForbiddenError,
  );
});
