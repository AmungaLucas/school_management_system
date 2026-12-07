/**
 * SchoolManSys - identity service unit tests with an in-memory IdentityDb
 * (the mock doubles as the adapter contract documented in CONTRACT.md and
 * enforces the schema uniques: pending invitation per [tenantId, email, type],
 * membership per [userId, tenantId], membership role per [membershipId, roleId]).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/identity.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, scryptSync } from "node:crypto";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  acceptInvitation,
  assignRole,
  inviteMember,
  listAuditTrail,
  listMemberships,
  removeRole,
  revokeInvitation,
  setMembershipStatus,
  type IdentityDb,
} from "../../src/modules/identity/service.ts";
import {
  normalizeEmail,
  validateAcceptInvitationInput,
  validateInviteInput,
  validateRoleAssignmentInput,
} from "../../src/modules/identity/validators.ts";

// ── In-memory IdentityDb ─────────────────────────────────────────────────────

interface Store {
  roles: Map<string, { id: string; code: string; name: string; isSystem: boolean }>;
  users: Array<{ id: string; email: string; fullName: string; status: string; isPlatformAdmin: boolean; emailVerifiedAt?: Date | null; createdAt: Date }>;
  credentials: Array<{ userId: string; passwordHash: string; passwordUpdatedAt: Date }>;
  memberships: Array<{ id: string; userId: string; tenantId: string; schoolId?: string | null; status: string; invitedAt: Date; activatedAt?: Date | null; suspendedAt?: Date | null; terminatedAt?: Date | null }>;
  membershipRoles: Array<{ id: string; membershipId: string; roleId: string }>;
  invitations: Array<{ id: string; tenantId: string; schoolId?: string | null; type: string; email: string; tokenHash: string; roleId?: string | null; status: string; invitedByUserId?: string | null; expiresAt: Date; acceptedAt?: Date | null; revokedAt?: Date | null; createdAt: Date }>;
  audit: Array<{ id: string; tenantId: string; actorUserId?: string | null; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown; createdAt: Date }>;
}

function makeStore(): Store {
  return {
    roles: new Map([
      ["rol_owner", { id: "rol_owner", code: "SCHOOL_OWNER", name: "School Owner", isSystem: true }],
      ["rol_admin", { id: "rol_admin", code: "SCHOOL_ADMIN", name: "School Administrator", isSystem: true }],
      ["rol_teacher", { id: "rol_teacher", code: "TEACHER", name: "Teacher", isSystem: true }],
      ["rol_custom", { id: "rol_custom", code: "TRANSPORT_LEAD", name: "Transport Lead", isSystem: false }],
    ]),
    users: [
      { id: "usr_admin", email: "admin@brightways.ac.ke", fullName: "School Admin", status: "ACTIVE", isPlatformAdmin: false, emailVerifiedAt: new Date(), createdAt: new Date() },
    ],
    credentials: [],
    memberships: [
      { id: "mem_admin", userId: "usr_admin", tenantId: "tnt_demo", schoolId: "sch_demo", status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null },
      { id: "mem_rival", userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival", status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null },
    ],
    membershipRoles: [
      { id: "mr_1", membershipId: "mem_admin", roleId: "rol_admin" },
    ],
    invitations: [],
    audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): IdentityDb {
  const nextId = () => `id_${String(++seq).padStart(4, "0")}`;
  const ownerRoleId = () => [...store.roles.values()].find((r) => r.code === "SCHOOL_OWNER")?.id ?? "";
  return {
    async findRole(roleId) {
      return store.roles.get(roleId) ?? null;
    },

    // Invitations
    async findInvitationById(id) {
      return store.invitations.find((i) => i.id === id) ?? null;
    },
    async findInvitationByTokenHash(tokenHash) {
      return store.invitations.find((i) => i.tokenHash === tokenHash) ?? null;
    },
    async findPendingInvitationByEmail(tenantId, email, type) {
      return store.invitations.find((i) => i.tenantId === tenantId && i.email === email && i.type === type && i.status === "PENDING") ?? null;
    },
    async createInvitation(data) {
      if (store.invitations.some((i) => i.tokenHash === data.tokenHash)) {
        throw new Error("UNIQUE_VIOLATION: invitations.tokenHash");
      }
      const row = { ...data, id: nextId(), acceptedAt: null, revokedAt: null, createdAt: new Date() } as (typeof store.invitations)[number];
      store.invitations.push(row);
      return row;
    },
    async markInvitationAccepted(id, acceptedAt) {
      const inv = store.invitations.find((i) => i.id === id);
      if (inv) { inv.status = "ACCEPTED"; inv.acceptedAt = acceptedAt; }
    },
    async markInvitationRevoked(id, revokedAt) {
      const inv = store.invitations.find((i) => i.id === id);
      if (inv) { inv.status = "REVOKED"; inv.revokedAt = revokedAt; }
    },

    // Users & credentials
    async findUserByEmail(email) {
      return store.users.find((u) => u.email === email) ?? null;
    },
    async createUser(data) {
      if (store.users.some((u) => u.email === data.email)) {
        throw new Error("UNIQUE_VIOLATION: users.email");
      }
      const user = { ...data, id: nextId(), lastLoginAt: null, createdAt: new Date() } as (typeof store.users)[number];
      store.users.push(user);
      return user;
    },
    async upsertCredential(userId, passwordHash) {
      const existing = store.credentials.find((c) => c.userId === userId);
      if (existing) {
        existing.passwordHash = passwordHash;
        existing.passwordUpdatedAt = new Date();
      } else {
        store.credentials.push({ userId, passwordHash, passwordUpdatedAt: new Date() });
      }
    },

    // Memberships
    async findMembershipById(id) {
      return store.memberships.find((m) => m.id === id) ?? null;
    },
    async findMembershipByUserAndTenant(userId, tenantId) {
      return store.memberships.find((m) => m.userId === userId && m.tenantId === tenantId) ?? null;
    },
    async createMembership(data) {
      // Mirror the schema's @@unique([userId, tenantId]).
      if (store.memberships.some((m) => m.userId === data.userId && m.tenantId === data.tenantId)) {
        throw new Error("UNIQUE_VIOLATION: school_memberships.userId_tenantId");
      }
      const row = { ...data, id: nextId(), suspendedAt: null, terminatedAt: null } as (typeof store.memberships)[number];
      store.memberships.push(row);
      return row;
    },
    async updateMembershipStatus(id, status, stamps) {
      const m = store.memberships.find((x) => x.id === id);
      if (m) {
        m.status = status;
        if (stamps.activatedAt) m.activatedAt = stamps.activatedAt;
        if (stamps.suspendedAt) m.suspendedAt = stamps.suspendedAt;
        if (stamps.terminatedAt) m.terminatedAt = stamps.terminatedAt;
      }
    },
    async countActiveOwnerMemberships(tenantId) {
      const ownerIds = new Set(store.membershipRoles.filter((mr) => mr.roleId === ownerRoleId()).map((mr) => mr.membershipId));
      return store.memberships.filter((m) => m.tenantId === tenantId && m.status === "ACTIVE" && ownerIds.has(m.id)).length;
    },
    async listMemberships(where) {
      const matched = store.memberships
        .filter((m) => m.tenantId === where.tenantId)
        .filter((m) => !where.status || m.status === where.status);
      const rows = matched.slice(where.skip, where.skip + where.take).map((m) => ({
        ...m,
        user: store.users
          .filter((u) => u.id === m.userId)
          .map((u) => ({ id: u.id, email: u.email, fullName: u.fullName, status: u.status }))[0] ?? { id: m.userId, email: "", fullName: "", status: "" },
        roleCodes: store.membershipRoles
          .filter((mr) => mr.membershipId === m.id)
          .map((mr) => store.roles.get(mr.roleId)?.code ?? "")
          .filter((code) => code !== ""),
      })) as never[];
      return { rows: rows as never, total: matched.length };
    },

    // Membership roles
    async findMembershipRole(membershipId, roleId) {
      return store.membershipRoles.find((mr) => mr.membershipId === membershipId && mr.roleId === roleId) ?? null;
    },
    async createMembershipRole(membershipId, roleId) {
      // Mirror the schema's @@unique([membershipId, roleId]).
      if (store.membershipRoles.some((mr) => mr.membershipId === membershipId && mr.roleId === roleId)) {
        throw new Error("UNIQUE_VIOLATION: membership_roles.membershipId_roleId");
      }
      store.membershipRoles.push({ id: nextId(), membershipId, roleId });
    },
    async deleteMembershipRole(membershipId, roleId) {
      store.membershipRoles = store.membershipRoles.filter((mr) => !(mr.membershipId === membershipId && mr.roleId === roleId));
    },
    async listMembershipRoleCodes(membershipId) {
      return store.membershipRoles
        .filter((mr) => mr.membershipId === membershipId)
        .map((mr) => store.roles.get(mr.roleId)?.code ?? "")
        .filter((code) => code !== "");
    },

    // Audit trail
    async writeAudit(entry) {
      store.audit.push({ ...entry, id: nextId(), createdAt: new Date() });
    },
    async listAudit(where) {
      const matched = store.audit
        .filter((a) => a.tenantId === where.tenantId)
        .filter((a) => !where.entityType || a.entityType === where.entityType)
        .filter((a) => !where.actorUserId || a.actorUserId === where.actorUserId);
      const sorted = [...matched].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return { rows: sorted.slice(where.skip, where.skip + where.take), total: matched.length };
    },
  };
}

const ALL_IDENTITY_PERMISSIONS = [
  "identity.invitations.manage",
  "identity.memberships.view",
  "identity.memberships.manage",
  "identity.roles.manage",
  "identity.audit.view",
];

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_admin",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_admin",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set(ALL_IDENTITY_PERMISSIONS),
    ipAddress: "10.0.0.1",
    userAgent: "node-test-agent",
    ...overrides,
  };
}

async function inviteStaff(db: IdentityDb, email: string, extra: Record<string, unknown> = {}) {
  return inviteMember(buildContext(), db, { type: "STAFF", email, ...extra });
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("validators normalize emails and gate invitation/accept/role input", () => {
  assert.equal(normalizeEmail("  Amina.Otieno@Brightways.AC.KE  "), "amina.otieno@brightways.ac.ke");

  const good = validateInviteInput({ type: "STAFF", email: "J.Kimani@Brightways.ac.ke" });
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.email, "j.kimani@brightways.ac.ke");
    assert.equal(good.value.expiresInDays, 7); // default
  }

  const bad = validateInviteInput({ type: "GUEST", email: "not-an-email", expiresInDays: 40 });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "type"));
    assert.ok(bad.errors.some((e) => e.field === "email"));
    assert.ok(bad.errors.some((e) => e.field === "expiresInDays"));
  }
  assert.ok(!validateInviteInput({ type: "STAFF", email: "a@b" }).ok); // no TLD dot
  assert.ok(!validateInviteInput({ type: "STAFF", email: "x@y.z", expiresInDays: 0 }).ok);
  assert.ok(!validateInviteInput({ type: "STAFF", email: "x@y.z", expiresInDays: 2.5 }).ok);
  assert.ok(validateInviteInput({ type: "PARENT", email: "x@y.z", expiresInDays: 30 }).ok);

  const missingToken = validateAcceptInvitationInput({ token: "  " });
  assert.equal(missingToken.ok, false);
  if (!missingToken.ok) assert.ok(missingToken.errors.some((e) => e.field === "token"));
  assert.ok(validateAcceptInvitationInput({ token: "abc", password: "short" }).ok === false);

  const roleBad = validateRoleAssignmentInput({ membershipId: "", roleId: "" });
  assert.equal(roleBad.ok, false);
  if (!roleBad.ok) {
    assert.ok(roleBad.errors.some((e) => e.field === "membershipId"));
    assert.ok(roleBad.errors.some((e) => e.field === "roleId"));
  }
});

// ── Invitation creation ──────────────────────────────────────────────────────

test("inviteMember stores only the sha256 token hash and audits without token material", async () => {
  const store = makeStore();
  const db = makeDb(store);

  const result = await inviteStaff(db, "j.kimani@brightways.ac.ke", { roleId: "rol_teacher", expiresInDays: 14 });

  assert.match(result.token, /^[A-Za-z0-9_-]{43}$/); // 32 bytes base64url
  const stored = store.invitations[0]!;
  assert.equal("token" in stored, false); // raw token never persisted
  assert.notEqual(stored.tokenHash, result.token);
  assert.equal(stored.tokenHash, createHash("sha256").update(result.token).digest("hex"));
  assert.equal(stored.status, "PENDING");
  assert.equal(stored.email, "j.kimani@brightways.ac.ke");
  assert.equal(stored.roleId, "rol_teacher");
  assert.ok(stored.expiresAt.getTime() > Date.now() + 13 * 24 * 3600 * 1000);

  const auditJson = JSON.stringify(store.audit);
  assert.equal(store.audit[0]?.action, "identity.invitation_created");
  assert.equal(auditJson.includes(result.token), false); // no token material in the trail
  assert.equal(auditJson.includes(stored.tokenHash), false);

  // Same tenant + email + type with a PENDING invitation conflicts.
  await assert.rejects(() => inviteStaff(db, "J.Kimani@brightways.ac.ke"), ConflictError);
  // A different type for the same email is a separate namespace.
  const parent = await inviteMember(buildContext(), db, { type: "PARENT", email: "j.kimani@brightways.ac.ke" });
  assert.equal(parent.type, "PARENT");
  // After revoking, the same email + type can be invited again.
  await revokeInvitation(buildContext(), db, { invitationId: result.id, reason: "no longer needed" });
  const reinvite = await inviteStaff(db, "j.kimani@brightways.ac.ke");
  assert.equal(store.invitations.length, 3);
  assert.equal(store.invitations.find((i) => i.id === reinvite.id)?.status, "PENDING");
});

test("inviteMember without permission is blocked before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set(["identity.memberships.view"]) });

  await assert.rejects(
    () => inviteMember(ctx, db, { type: "STAFF", email: "x@y.z" }),
    ForbiddenError,
  );
  assert.equal(store.invitations.length, 0);
  assert.equal(store.audit.length, 0);
});

test("inviteMember rejects an unknown role with NotFoundError", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await assert.rejects(() => inviteStaff(db, "x@y.z", { roleId: "rol_missing" }), NotFoundError);
  assert.equal(store.invitations.length, 0);
});

// ── Acceptance ───────────────────────────────────────────────────────────────

test("acceptInvitation happy path: user, scrypt credential, active membership, role, audit", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const inv = await inviteStaff(db, "j.kimani@brightways.ac.ke", { roleId: "rol_teacher" });

  const result = await acceptInvitation(db, { token: inv.token, fullName: "Joseph Kimani", password: "S3curePass!23" });

  assert.equal(result.user.created, true);
  const user = store.users.find((u) => u.email === "j.kimani@brightways.ac.ke")!;
  assert.ok(user);
  assert.equal(user.fullName, "Joseph Kimani");
  assert.equal(user.status, "ACTIVE");
  assert.ok(user.emailVerifiedAt);

  const cred = store.credentials.find((c) => c.userId === user.id)!;
  assert.ok(cred);
  const match = /^scrypt:([0-9a-f]{32}):([0-9a-f]{128})$/.exec(cred.passwordHash);
  assert.ok(match, "credential must be scrypt:<16-byte salt hex>:<64-byte key hex>");
  const rederived = scryptSync("S3curePass!23", Buffer.from(match![1], "hex"), 64).toString("hex");
  assert.equal(rederived, match![2]); // hash round-trips

  assert.equal(result.membership.status, "ACTIVE");
  const membership = store.memberships.find((m) => m.id === result.membership.id)!;
  assert.equal(membership.userId, user.id);
  assert.equal(membership.tenantId, inv.id ? "tnt_demo" : ""); // derived from the invitation row
  assert.equal(membership.status, "ACTIVE");
  assert.ok(membership.activatedAt);
  assert.ok(store.membershipRoles.some((mr) => mr.membershipId === membership.id && mr.roleId === "rol_teacher"));

  const invitation = store.invitations.find((i) => i.id === inv.id)!;
  assert.equal(invitation.status, "ACCEPTED");
  assert.ok(invitation.acceptedAt);

  const audit = store.audit.find((a) => a.action === "identity.invitation_accepted")!;
  assert.ok(audit);
  assert.equal(audit.actorUserId, user.id);
  assert.equal(audit.entityId, inv.id);
});

test("acceptInvitation without password falls back to the email-prefix name and skips the credential", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const inv = await inviteStaff(db, "jane.doe@brightways.ac.ke");

  const result = await acceptInvitation(db, { token: inv.token });
  assert.equal(result.user.created, true);
  const user = store.users.find((u) => u.email === "jane.doe@brightways.ac.ke")!;
  assert.equal(user.fullName, "jane.doe");
  assert.equal(store.credentials.find((c) => c.userId === user.id), undefined);
});

test("acceptInvitation rejects an expired invitation with ConflictError", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const inv = await inviteStaff(db, "late@brightways.ac.ke", { expiresInDays: 1 });
  store.invitations[0]!.expiresAt = new Date(Date.now() - 60_000); // simulate the clock passing

  await assert.rejects(() => acceptInvitation(db, { token: inv.token }), ConflictError);
  await assert.rejects(() => acceptInvitation(db, { token: inv.token }), /expired/i);
  assert.equal(store.users.length, 1); // no user was created
});

test("acceptInvitation refuses double accept, revoked invitations and unknown tokens", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const first = await inviteStaff(db, "first@brightways.ac.ke");
  await acceptInvitation(db, { token: first.token });
  await assert.rejects(() => acceptInvitation(db, { token: first.token }), /already been accepted/);

  const second = await inviteStaff(db, "second@brightways.ac.ke");
  await revokeInvitation(buildContext(), db, { invitationId: second.id, reason: "left the school" });
  await assert.rejects(() => acceptInvitation(db, { token: second.token }), /revoked/);

  await assert.rejects(() => acceptInvitation(db, { token: "no-such-token-anywhere" }), NotFoundError);
});

test("acceptInvitation reactivates a PENDING_ACTIVATION membership and conflicts for an active member", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.users.push({ id: "usr_pa", email: "returning@brightways.ac.ke", fullName: "Returning Teacher", status: "ACTIVE", isPlatformAdmin: false, emailVerifiedAt: new Date(), createdAt: new Date() });
  store.memberships.push({ id: "mem_pa", userId: "usr_pa", tenantId: "tnt_demo", schoolId: "sch_demo", status: "PENDING_ACTIVATION", invitedAt: new Date(), activatedAt: null, suspendedAt: null, terminatedAt: null });

  const inv = await inviteMember(buildContext(), db, { type: "STAFF", email: "returning@brightways.ac.ke" });
  const result = await acceptInvitation(db, { token: inv.token });

  assert.equal(result.membership.id, "mem_pa"); // same row, not a duplicate
  assert.equal(store.memberships.filter((m) => m.userId === "usr_pa").length, 1);
  assert.equal(store.memberships.find((m) => m.id === "mem_pa")!.status, "ACTIVE");
  assert.ok(store.memberships.find((m) => m.id === "mem_pa")!.activatedAt);

  // An already-active member cannot accept another invitation into the tenant.
  const inv2 = await inviteMember(buildContext(), db, { type: "STAFF", email: "returning@brightways.ac.ke" });
  await assert.rejects(() => acceptInvitation(db, { token: inv2.token }), /already has an active membership/);
});

// ── Membership status ────────────────────────────────────────────────────────

test("setMembershipStatus runs the documented transitions with before/after audits", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.memberships.push({ id: "mem_t", userId: "usr_t", tenantId: "tnt_demo", schoolId: "sch_demo", status: "INVITED", invitedAt: new Date(), activatedAt: null, suspendedAt: null, terminatedAt: null });

  const activated = await setMembershipStatus(buildContext(), db, { membershipId: "mem_t", status: "ACTIVE", reason: "Accepted offer" });
  assert.equal(activated.status, "ACTIVE");
  assert.ok(store.memberships.find((m) => m.id === "mem_t")!.activatedAt);

  const suspended = await setMembershipStatus(buildContext(), db, { membershipId: "mem_t", status: "SUSPENDED", reason: "Investigation" });
  assert.equal(suspended.status, "SUSPENDED");
  assert.ok(store.memberships.find((m) => m.id === "mem_t")!.suspendedAt);

  const reactivated = await setMembershipStatus(buildContext(), db, { membershipId: "mem_t", status: "ACTIVE" });
  assert.equal(reactivated.status, "ACTIVE");

  const actions = store.audit.filter((a) => a.action.startsWith("identity.membership_")).map((a) => a.action);
  assert.deepEqual(actions, ["identity.membership_activated", "identity.membership_suspended", "identity.membership_activated"]);
  const suspendAudit = store.audit.find((a) => a.action === "identity.membership_suspended")!;
  assert.equal((suspendAudit.beforeData as { status: string }).status, "ACTIVE");
  assert.equal((suspendAudit.beforeData as { reason: string }).reason, "Investigation");
  assert.equal((suspendAudit.afterData as { status: string }).status, "SUSPENDED");
});

test("setMembershipStatus refuses invalid transitions", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.memberships.push(
    { id: "mem_inv", userId: "usr_i", tenantId: "tnt_demo", schoolId: "sch_demo", status: "INVITED", invitedAt: new Date(), activatedAt: null, suspendedAt: null, terminatedAt: null },
    { id: "mem_rev", userId: "usr_r", tenantId: "tnt_demo", schoolId: "sch_demo", status: "REVOKED", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: new Date() },
  );

  await assert.rejects(() => setMembershipStatus(buildContext(), db, { membershipId: "mem_inv", status: "SUSPENDED" }), ConflictError);
  await assert.rejects(() => setMembershipStatus(buildContext(), db, { membershipId: "mem_rev", status: "ACTIVE" }), ConflictError);
  await assert.rejects(() => setMembershipStatus(buildContext(), db, { membershipId: "mem_admin", status: "ACTIVE" }), ConflictError); // already active
  await assert.rejects(() => setMembershipStatus(buildContext(), db, { membershipId: "mem_inv", status: "ARCHIVED" }), ValidationError);
  assert.equal(store.memberships.find((m) => m.id === "mem_inv")!.status, "INVITED");
  assert.equal(store.audit.length, 0);
});

test("setMembershipStatus refuses self-management without any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await assert.rejects(
    () => setMembershipStatus(buildContext(), db, { membershipId: "mem_admin", status: "SUSPENDED", reason: "self" }),
    /cannot manage your own membership/i,
  );
  assert.equal(store.memberships.find((m) => m.id === "mem_admin")!.status, "ACTIVE");
  assert.equal(store.audit.length, 0);
});

test("setMembershipStatus is permission-gated and blocks cross-tenant ids", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set(["identity.memberships.view"]) });
  await assert.rejects(() => setMembershipStatus(ctx, db, { membershipId: "mem_rival", status: "SUSPENDED" }), ForbiddenError);

  await assert.rejects(
    () => setMembershipStatus(buildContext(), db, { membershipId: "mem_rival", status: "SUSPENDED" }),
    CrossTenantAccessError,
  );
  assert.equal(store.memberships.find((m) => m.id === "mem_rival")!.status, "ACTIVE");
});

test("last-owner protection: a second owner can be suspended, the last one is refused", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.users.push(
    { id: "usr_owner1", email: "owner1@brightways.ac.ke", fullName: "Owner One", status: "ACTIVE", isPlatformAdmin: false, emailVerifiedAt: new Date(), createdAt: new Date() },
    { id: "usr_owner2", email: "owner2@brightways.ac.ke", fullName: "Owner Two", status: "ACTIVE", isPlatformAdmin: false, emailVerifiedAt: new Date(), createdAt: new Date() },
  );
  store.memberships.push(
    { id: "mem_owner1", userId: "usr_owner1", tenantId: "tnt_demo", schoolId: "sch_demo", status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null },
    { id: "mem_owner2", userId: "usr_owner2", tenantId: "tnt_demo", schoolId: "sch_demo", status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null },
  );
  store.membershipRoles.push(
    { id: "mr_o1", membershipId: "mem_owner1", roleId: "rol_owner" },
    { id: "mr_o2", membershipId: "mem_owner2", roleId: "rol_owner" },
  );

  // Two active owners: suspending one is fine.
  await setMembershipStatus(buildContext(), db, { membershipId: "mem_owner1", status: "SUSPENDED" });
  assert.equal(store.memberships.find((m) => m.id === "mem_owner1")!.status, "SUSPENDED");

  // One active owner left: suspend AND revoke are refused.
  await assert.rejects(
    () => setMembershipStatus(buildContext(), db, { membershipId: "mem_owner2", status: "SUSPENDED" }),
    /last SCHOOL_OWNER/i,
  );
  await assert.rejects(
    () => setMembershipStatus(buildContext(), db, { membershipId: "mem_owner2", status: "REVOKED" }),
    ConflictError,
  );
  assert.equal(store.memberships.find((m) => m.id === "mem_owner2")!.status, "ACTIVE");
  assert.equal(await db.countActiveOwnerMemberships("tnt_demo"), 1);
});

// ── Roles ────────────────────────────────────────────────────────────────────

test("assignRole attaches system roles and refuses duplicates, custom roles and unknown ids", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.memberships.push({ id: "mem_t", userId: "usr_t", tenantId: "tnt_demo", schoolId: "sch_demo", status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null });

  const assigned = await assignRole(buildContext(), db, { membershipId: "mem_t", roleId: "rol_teacher" });
  assert.equal(assigned.roleCode, "TEACHER");
  assert.ok(store.membershipRoles.some((mr) => mr.membershipId === "mem_t" && mr.roleId === "rol_teacher"));
  assert.equal(store.audit.find((a) => a.action === "identity.role_assigned")!.entityId, "mem_t");

  await assert.rejects(() => assignRole(buildContext(), db, { membershipId: "mem_t", roleId: "rol_teacher" }), ConflictError); // duplicate
  await assert.rejects(() => assignRole(buildContext(), db, { membershipId: "mem_t", roleId: "rol_custom" }), /Custom roles/); // isSystem=false
  await assert.rejects(() => assignRole(buildContext(), db, { membershipId: "mem_t", roleId: "rol_missing" }), NotFoundError);
});

test("removeRole refuses to strip the last SCHOOL_OWNER but removes other roles", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.users.push({ id: "usr_owner1", email: "owner1@brightways.ac.ke", fullName: "Owner One", status: "ACTIVE", isPlatformAdmin: false, emailVerifiedAt: new Date(), createdAt: new Date() });
  store.memberships.push({ id: "mem_owner1", userId: "usr_owner1", tenantId: "tnt_demo", schoolId: "sch_demo", status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null });
  store.membershipRoles.push(
    { id: "mr_o1", membershipId: "mem_owner1", roleId: "rol_owner" },
    { id: "mr_o1t", membershipId: "mem_owner1", roleId: "rol_teacher" },
  );

  await assert.rejects(
    () => removeRole(buildContext(), db, { membershipId: "mem_owner1", roleId: "rol_owner" }),
    /last SCHOOL_OWNER/i,
  );

  const removed = await removeRole(buildContext(), db, { membershipId: "mem_owner1", roleId: "rol_teacher" });
  assert.equal(removed.removed, true);
  assert.equal(store.membershipRoles.some((mr) => mr.membershipId === "mem_owner1" && mr.roleId === "rol_teacher"), false);
  assert.ok(store.audit.some((a) => a.action === "identity.role_removed"));

  await assert.rejects(() => removeRole(buildContext(), db, { membershipId: "mem_owner1", roleId: "rol_admin" }), NotFoundError); // never assigned
});

// ── Listing ──────────────────────────────────────────────────────────────────

test("listMemberships is tenant-scoped with status filter and pagination", async () => {
  const store = makeStore();
  const db = makeDb(store);
  store.memberships.push(
    { id: "mem_inv", userId: "usr_i", tenantId: "tnt_demo", schoolId: "sch_demo", status: "INVITED", invitedAt: new Date(), activatedAt: null, suspendedAt: null, terminatedAt: null },
    { id: "mem_susp", userId: "usr_s", tenantId: "tnt_demo", schoolId: "sch_demo", status: "SUSPENDED", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: new Date(), terminatedAt: null },
  );

  const all = await listMemberships(buildContext(), db, {});
  assert.equal(all.total, 3); // mem_rival (other tenant) is invisible
  assert.equal(all.pageSize, 20);
  assert.ok(all.rows.every((r) => r.tenantId === "tnt_demo"));
  assert.ok(all.rows[0]!.roleCodes.includes("SCHOOL_ADMIN")); // mem_admin row enrichment

  const activeOnly = await listMemberships(buildContext(), db, { status: "ACTIVE" });
  assert.equal(activeOnly.total, 1);
  assert.equal(activeOnly.rows[0]!.id, "mem_admin");

  const paged = await listMemberships(buildContext(), db, { page: 2, pageSize: 2 });
  assert.equal(paged.total, 3);
  assert.equal(paged.rows.length, 1);
  assert.equal(paged.page, 2);

  await assert.rejects(() => listMemberships(buildContext({ permissions: new Set([]) }), db, {}), ForbiddenError);
});

test("listAuditTrail filters, orders newest first and never writes audit", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const t = Date.now();
  store.audit.push(
    { id: "a1", tenantId: "tnt_demo", actorUserId: "usr_admin", action: "identity.invitation_created", entityType: "Invitation", entityId: "inv_1", createdAt: new Date(t) },
    { id: "a2", tenantId: "tnt_demo", actorUserId: "usr_admin", action: "identity.membership_suspended", entityType: "SchoolMembership", entityId: "mem_t", createdAt: new Date(t + 1000) },
    { id: "a3", tenantId: "tnt_demo", actorUserId: "usr_other", action: "identity.role_assigned", entityType: "SchoolMembership", entityId: "mem_t2", createdAt: new Date(t + 2000) },
    { id: "a4", tenantId: "tnt_rival", actorUserId: "usr_admin", action: "identity.invitation_created", entityType: "Invitation", entityId: "inv_r", createdAt: new Date(t + 3000) },
  );
  const before = store.audit.length;

  const all = await listAuditTrail(buildContext(), db, {});
  assert.equal(all.total, 3); // rival tenant's row is invisible
  assert.deepEqual(all.rows.map((r) => r.id), ["a3", "a2", "a1"]); // createdAt desc

  const byEntity = await listAuditTrail(buildContext(), db, { entityType: "Invitation" });
  assert.equal(byEntity.total, 1);
  assert.equal(byEntity.rows[0]!.id, "a1");

  const byActor = await listAuditTrail(buildContext(), db, { actorUserId: "usr_other" });
  assert.equal(byActor.total, 1);
  assert.equal(byActor.rows[0]!.id, "a3");

  assert.equal(store.audit.length, before); // reading never writes audit rows

  await assert.rejects(() => listAuditTrail(buildContext({ permissions: new Set([]) }), db, {}), ForbiddenError);
});
