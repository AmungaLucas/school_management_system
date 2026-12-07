/**
 * SchoolManSys - password reset tests (audit Ch.5 §5.1): staff-initiated
 * tokens, public consumption, single-use + expiry, cross-tenant isolation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { initiatePasswordReset, performPasswordReset } from "../../src/modules/identity/password-reset.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

function makeStore() {
  const users = new Map<string, { id: string; tenantId: string | null; email: string; fullName: string; status: string }>([
    ["user-1", { id: "user-1", tenantId: "t1", email: "jane@school.ac.ke", fullName: "Jane Wanjiru", status: "ACTIVE" }],
    ["user-2", { id: "user-2", tenantId: "t2", email: "other@school2.ac.ke", fullName: "Other Tenant User", status: "ACTIVE" }],
    ["user-3", { id: "user-3", tenantId: "t1", email: "suspended@school.ac.ke", fullName: "Suspended User", status: "SUSPENDED" }],
  ]);
  const tokens: Array<{ id: string; tenantId: string; userId: string; tokenHash: string; expiresAt: Date; usedAt: Date | null }> = [];
  const credentials = new Map<string, string>([["user-1", "scrypt:old:hash"]]);
  const audit: string[] = [];
  const ctx: TenantContext = {
    userId: "admin-1", tenantId: "t1", schoolId: "s1", membershipId: "m1",
    membershipStatus: "ACTIVE", roleCodes: [], permissions: new Set(["identity.memberships.manage"]),
  } as unknown as TenantContext;
  return { users, tokens, credentials, audit, ctx };
}

function resetDb(store: ReturnType<typeof makeStore>) {
  let seq = 0;
  return {
    findUserById: async (id: string) => store.users.get(id) ?? null,
    createPasswordResetToken: async (data: { tenantId: string; userId: string; tokenHash: string; expiresAt: Date }) => {
      const row = { id: `prt-${++seq}`, usedAt: null as Date | null, ...data };
      store.tokens.push(row);
      return row;
    },
    findPasswordResetTokenByHash: async (tokenHash: string) => store.tokens.find((t) => t.tokenHash === tokenHash) ?? null,
    markPasswordResetTokenUsed: async (id: string, usedAt: Date) => {
      const row = store.tokens.find((t) => t.id === id)!;
      row.usedAt = usedAt;
    },
    findUserCredentialByUserId: async (userId: string) =>
      store.credentials.has(userId) ? { userId, passwordHash: store.credentials.get(userId)! } : null,
    updateCredentialPassword: async (userId: string, passwordHash: string) => {
      store.credentials.set(userId, passwordHash);
    },
    writeAudit: async (entry: { action: string }) => {
      store.audit.push(entry.action);
    },
  } as never;
}

test("staff can mint a reset token for a user in their tenant; raw token is returned once", async () => {
  const store = makeStore();
  const result = await initiatePasswordReset(store.ctx, resetDb(store), "user-1");
  assert.equal(result.userId, "user-1");
  assert.ok(result.token.length >= 40);
  assert.equal(store.tokens.length, 1);
  assert.equal(store.tokens[0]!.tokenHash.length, 64); // sha256 hex - raw token never stored
  assert.ok(store.audit.includes("identity.password_reset_initiated"));
});

test("users from other tenants are NotFound, never Forbidden (no existence leak)", async () => {
  const store = makeStore();
  await assert.rejects(initiatePasswordReset(store.ctx, resetDb(store), "user-2"), NotFoundError);
});

test("missing permission is Forbidden; suspended users are Conflict", async () => {
  const store = makeStore();
  (store.ctx.permissions as Set<string>).delete("identity.memberships.manage");
  await assert.rejects(initiatePasswordReset(store.ctx, resetDb(store), "user-1"), ForbiddenError);
  const store2 = makeStore();
  await assert.rejects(initiatePasswordReset(store2.ctx, resetDb(store2), "user-3"), /ACTIVE/);
});

test("performPasswordReset sets a NEW scrypt credential and marks the token used", async () => {
  const store = makeStore();
  const db = resetDb(store);
  const { token } = await initiatePasswordReset(store.ctx, db, "user-1");
  const result = await performPasswordReset(db, { token, password: "NewPassw0rd!" });
  assert.equal(result.userId, "user-1");
  const hash = store.credentials.get("user-1")!;
  assert.match(hash, /^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
  assert.notEqual(hash, "scrypt:old:hash");
  assert.ok(store.tokens[0]!.usedAt instanceof Date);
  assert.ok(store.audit.includes("identity.password_reset_completed"));
});

test("a used token cannot be replayed; unknown and expired tokens are NotFound", async () => {
  const store = makeStore();
  const db = resetDb(store);
  const { token } = await initiatePasswordReset(store.ctx, db, "user-1");
  await performPasswordReset(db, { token, password: "NewPassw0rd!" });
  await assert.rejects(performPasswordReset(db, { token, password: "NewPassw0rd!" }), NotFoundError);
  await assert.rejects(performPasswordReset(db, { token: "nonsense", password: "NewPassw0rd!" }), NotFoundError);
  store.tokens[0]!.usedAt = null;
  store.tokens[0]!.expiresAt = new Date(Date.now() - 1000);
  await assert.rejects(performPasswordReset(db, { token, password: "NewPassw0rd!" }), NotFoundError);
});

test("weak passwords are rejected by the same rule the invitation flow uses", async () => {
  const store = makeStore();
  const db = resetDb(store);
  const { token } = await initiatePasswordReset(store.ctx, db, "user-1");
  await assert.rejects(performPasswordReset(db, { token, password: "short" }), ValidationError);
});
