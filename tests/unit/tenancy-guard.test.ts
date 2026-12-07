/**
 * SchoolManSys - tenancy layer unit tests (pure, no database).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/tenancy-guard.test.ts
 * or with vitest-compatible bundlers. Verified in the build workspace via
 * scripts/run-unit-tests.sh (esbuild bundle + plain node).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ForbiddenError,
  MembershipInactiveError,
  NotFoundError,
  ValidationError,
  CrossTenantAccessError,
  toErrorEnvelope,
} from "../../src/lib/tenancy/errors.ts";
import {
  assertSameTenant,
  hasPermission,
  requirePermission,
  scopedTenantWhere,
} from "../../src/lib/tenancy/guard.ts";
import { resolveTenantContext, type MembershipReader, type TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_1",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_1",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set(["learners.view", "learners.create"]),
    ...overrides,
  };
}

test("hasPermission and requirePermission accept catalog codes", () => {
  const ctx = buildContext();
  assert.equal(hasPermission(ctx, "learners.view"), true);
  requirePermission(ctx, "learners.view"); // must not throw
});

test("requirePermission rejects codes outside the membership's roles", () => {
  const ctx = buildContext();
  assert.equal(hasPermission(ctx, "finance.payments.record"), false);
  assert.throws(() => requirePermission(ctx, "finance.payments.record"), ForbiddenError);
});

test("assertSameTenant passes inside the tenant and blocks cross-tenant ids", () => {
  const ctx = buildContext();
  assertSameTenant(ctx, "tnt_demo"); // ok
  assert.throws(() => assertSameTenant(ctx, "tnt_other"), CrossTenantAccessError);
  try {
    assertSameTenant(ctx, "tnt_other");
  } catch (e) {
    assert.equal((e as CrossTenantAccessError).code, "CROSS_TENANT_BLOCKED");
  }
});

test("scopedTenantWhere pins every list query to the context tenant", () => {
  const ctx = buildContext({ tenantId: "tnt_kilimani" });
  assert.deepEqual(scopedTenantWhere(ctx), { tenantId: "tnt_kilimani" });
});

function mockReader(opts: {
  tenantStatus?: string;
  membershipStatus?: string | null;
  roles?: string[];
  permissions?: string[];
}): MembershipReader {
  return {
    findTenant: async () => (opts.tenantStatus === "MISSING" ? null : { id: "tnt_demo", status: opts.tenantStatus ?? "ACTIVE" }),
    findActiveSchool: async () => ({ id: "sch_demo" }),
    findMembership: async () => (opts.membershipStatus === null ? null : { id: "mem_1", status: opts.membershipStatus ?? "ACTIVE" }),
    listRoleCodes: async () => opts.roles ?? ["SCHOOL_ADMIN"],
    listPermissionCodes: async () => opts.permissions ?? ["learners.view"],
  };
}

test("resolveTenantContext builds a full context for an active membership", async () => {
  const ctx = await resolveTenantContext(mockReader({}), {
    userId: "usr_1", tenantId: "tnt_demo", ipAddress: "10.0.0.1",
  });
  assert.equal(ctx.tenantId, "tnt_demo");
  assert.equal(ctx.schoolId, "sch_demo");
  assert.deepEqual(ctx.roleCodes, ["SCHOOL_ADMIN"]);
  assert.ok(ctx.permissions.has("learners.view"));
  assert.equal(ctx.ipAddress, "10.0.0.1");
});

test("resolveTenantContext refuses non-members and inactive memberships", async () => {
  await assert.rejects(
    () => resolveTenantContext(mockReader({ membershipStatus: null }), { userId: "usr_x", tenantId: "tnt_demo" }),
    ForbiddenError,
  );
  await assert.rejects(
    () => resolveTenantContext(mockReader({ membershipStatus: "INVITED" }), { userId: "usr_1", tenantId: "tnt_demo" }),
    MembershipInactiveError,
  );
});

test("resolveTenantContext blocks suspended tenants and unknown schools", async () => {
  await assert.rejects(
    () => resolveTenantContext(mockReader({ tenantStatus: "SUSPENDED" }), { userId: "usr_1", tenantId: "tnt_demo" }),
    /suspended/,
  );
  await assert.rejects(
    () => resolveTenantContext(mockReader({ tenantStatus: "MISSING" }), { userId: "usr_1", tenantId: "tnt_ghost" }),
    NotFoundError,
  );
});

test("error envelope maps codes and statuses and hides internals", () => {
  const validation = new ValidationError([{ field: "firstName", message: "This field is required" }]);
  assert.deepEqual(toErrorEnvelope(validation), {
    status: 422,
    body: { error: { code: "VALIDATION_FAILED", message: "Validation failed", fieldErrors: [{ field: "firstName", message: "This field is required" }] } },
  });
  assert.deepEqual(toErrorEnvelope(new Error("db socket hang up")), {
    status: 500,
    body: { error: { code: "INTERNAL", message: "Unexpected server error" } },
  });
});
