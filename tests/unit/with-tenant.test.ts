/**
 * SchoolManSys - route-handler glue tests (pure, no database, no Next.js).
 *
 * Covers the full withTenantHandler contract: 401 on missing session, the
 * resolveTenantContext paths surfaced as envelopes, bare-payload vs
 * jsonResponse results, the in-handler AsyncLocalStorage context,
 * x-forwarded-for extraction, error-envelope mapping (including the
 * CROSS_TENANT_BLOCKED guarantee) and the tenantFromRequest precedence.
 *
 * Verified in the build workspace via scripts/run-unit-tests.sh (esbuild
 * bundle + plain node); runs the same with `node --test` in the app repo.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  withTenantHandler,
  jsonResponse,
  type WithTenantDeps,
} from "../../src/adapters/with-tenant.ts";
import { tenantFromRequest } from "../../src/lib/tenant-from-request.ts";
import {
  ConflictError,
  CrossTenantAccessError,
  ValidationError,
} from "../../src/lib/tenancy/errors.ts";
import { getTenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import type { MembershipReader } from "../../src/lib/tenancy/tenant-context.ts";

/** MembershipReader stub: one ACTIVE tenant/school/membership unless overridden. */
function stubReader(overrides: Record<string, unknown> = {}): MembershipReader {
  return {
    async findTenant(tenantId: string) {
      return { id: tenantId, status: (overrides.tenantStatus as string) ?? "ACTIVE" };
    },
    async findActiveSchool(tenantId: string) {
      return { id: (overrides.schoolId as string) ?? "sch_1", tenantId };
    },
    async findMembership(_userId: string, _tenantId: string) {
      return { id: "mem_1", status: (overrides.membershipStatus as string) ?? "ACTIVE" };
    },
    async listRoleCodes() {
      return (overrides.roleCodes as string[]) ?? ["SCHOOL_ADMIN"];
    },
    async listPermissionCodes() {
      return (overrides.permissionCodes as string[]) ?? ["learners.view", "learners.create"];
    },
  } as MembershipReader;
}

function deps(reader: MembershipReader, session: { userId: string } | null = { userId: "usr_1" }): WithTenantDeps {
  return {
    adapter: reader,
    resolveSession: async () => session,
    tenantFromRequest: () => "tnt_demo",
  };
}

function req(headers: Record<string, string> = {}, url = "https://demo.schoolman.sys/api/learners"): any {
  return { headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, url };
}

test("missing session → 401 UNAUTHENTICATED envelope", async () => {
  const route = withTenantHandler(deps(stubReader(), null), async () => ({ ok: true }));
  const res = await route(req());
  assert.equal(res.status, 401);
  assert.deepEqual(res.body, { error: { code: "UNAUTHENTICATED", message: "Authentication required" } });
});

test("happy path: bare payload resolves to 200, ctx is the resolved tenant context", async () => {
  const route = withTenantHandler(
    deps(stubReader()),
    async (ctx) => ({ tenantId: ctx.tenantId, schoolId: ctx.schoolId, roles: ctx.roleCodes }),
  );
  const res = await route(req());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { tenantId: "tnt_demo", schoolId: "sch_1", roles: ["SCHOOL_ADMIN"] });
});

test("jsonResponse record passes status through (201)", async () => {
  const route = withTenantHandler(deps(stubReader()), async () => jsonResponse({ id: "lrn_1" }, 201));
  const res = await route(req());
  assert.equal(res.status, 201);
  assert.deepEqual(res.body, { id: "lrn_1" });
});

test("handler runs inside runInTenantContext: getTenantContext() returns the same ctx", async () => {
  const route = withTenantHandler(deps(stubReader()), async () => {
    const ctx = getTenantContext();
    return { membershipId: ctx.membershipId, perms: [...ctx.permissions].sort() };
  });
  const res = await route(req());
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { membershipId: "mem_1", perms: ["learners.create", "learners.view"] });
});

test("request metadata: x-forwarded-for left-most IP and user-agent reach the context", async () => {
  let seen: { ip?: string; ua?: string } = {};
  const route = withTenantHandler(deps(stubReader()), async (ctx) => {
    seen = { ip: ctx.ipAddress, ua: ctx.userAgent };
    return { ok: true };
  });
  await route(req({ "x-forwarded-for": "203.0.113.9, 10.0.0.1", "user-agent": "sms-test/1.0" }));
  assert.deepEqual(seen, { ip: "203.0.113.9", ua: "sms-test/1.0" });
});

test("SUSPENDED tenant → 403 TENANT_SUSPENDED envelope", async () => {
  const route = withTenantHandler(deps(stubReader({ tenantStatus: "SUSPENDED" })), async () => ({}));
  const res = await route(req());
  assert.equal(res.status, 403);
  assert.equal((res.body as any).error.code, "TENANT_SUSPENDED");
});

test("ARCHIVED tenant → 404 NOT_FOUND (School)", async () => {
  const route = withTenantHandler(deps(stubReader({ tenantStatus: "ARCHIVED" })), async () => ({}));
  const res = await route(req());
  assert.equal(res.status, 404);
  assert.equal((res.body as any).error.code, "NOT_FOUND");
});

test("no membership → 403 NO_MEMBERSHIP envelope", async () => {
  const reader = stubReader();
  reader.findMembership = async () => null;
  const route = withTenantHandler(deps(reader), async () => ({}));
  const res = await route(req());
  assert.equal(res.status, 403);
  assert.equal((res.body as any).error.code, "NO_MEMBERSHIP");
});

test("non-ACTIVE membership → 403 MEMBERSHIP_INACTIVE envelope", async () => {
  const route = withTenantHandler(deps(stubReader({ membershipStatus: "SUSPENDED" })), async () => ({}));
  const res = await route(req());
  assert.equal(res.status, 403);
  assert.equal((res.body as any).error.code, "MEMBERSHIP_INACTIVE");
});

test("handler throwing CrossTenantAccessError → 403 CROSS_TENANT_BLOCKED", async () => {
  const route = withTenantHandler(deps(stubReader()), async () => {
    throw new CrossTenantAccessError();
  });
  const res = await route(req());
  assert.equal(res.status, 403);
  assert.deepEqual(res.body, {
    error: { code: "CROSS_TENANT_BLOCKED", message: "Requested resource belongs to a different school" },
  });
});

test("handler throwing ConflictError → 409 CONFLICT envelope", async () => {
  const route = withTenantHandler(deps(stubReader()), async () => {
    throw new ConflictError("Allocation exceeds payment remainder");
  });
  const res = await route(req());
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, {
    error: { code: "CONFLICT", message: "Allocation exceeds payment remainder" },
  });
});

test("handler throwing ValidationError → 422 with fieldErrors preserved", async () => {
  const route = withTenantHandler(deps(stubReader()), async () => {
    throw new ValidationError([{ field: "sessionDate", message: "Date is in the future" }]);
  });
  const res = await route(req());
  assert.equal(res.status, 422);
  assert.deepEqual(res.body, {
    error: {
      code: "VALIDATION_FAILED",
      message: "Validation failed",
      fieldErrors: [{ field: "sessionDate", message: "Date is in the future" }],
    },
  });
});

test("unknown error → 500 INTERNAL, internals never leak", async () => {
  const route = withTenantHandler(deps(stubReader()), async () => {
    throw new Error("ECONNREFUSED 127.0.0.1:3306");
  });
  const res = await route(req());
  assert.equal(res.status, 500);
  const body = res.body as any;
  assert.equal(body.error.code, "INTERNAL");
  assert.ok(!body.error.message.includes("ECONNREFUSED"));
});

test("tenantFromRequest: subdomain wins over header and query", () => {
  const r = req({ host: "kilimani.schoolman.sys", "x-tenant": "tnt_other" }, "https://kilimani.schoolman.sys/x?tenant=tnt_query");
  assert.equal(tenantFromRequest(r), "kilimani");
});

test("tenantFromRequest: x-tenant header when host has no tenant subdomain", () => {
  const r = req({ host: "app.schoolman.sys", "x-tenant": "tnt_internal" });
  assert.equal(tenantFromRequest(r), "tnt_internal");
});

test("tenantFromRequest: ?tenant= only when explicitly enabled (dev mode)", () => {
  const r = req({ host: "localhost:3000" }, "http://localhost:3000/api?tenant=tnt_dev");
  assert.equal(tenantFromRequest(r), ""); // query opt-in is default-off
  assert.equal(tenantFromRequest(r, { allowQuery: true }), "tnt_dev");
});

test("tenantFromRequest: reserved and short hosts never yield a slug", () => {
  assert.equal(tenantFromRequest(req({ host: "www.schoolman.sys" })), "");
  assert.equal(tenantFromRequest(req({ host: "schoolman.sys" })), "");
  assert.equal(tenantFromRequest(req({ host: "localhost:3000" })), "");
  assert.equal(tenantFromRequest(req({})), "");
});

test("tenantFromRequest: allowHeader=false drops the header signal (hardened prod host)", () => {
  const r = req({ host: "schoolman.sys", "x-tenant": "tnt_other" });
  assert.equal(tenantFromRequest(r), "tnt_other"); // default: header trusted
  assert.equal(tenantFromRequest(r, { allowHeader: false }), ""); // hardened: no signal at all
});
