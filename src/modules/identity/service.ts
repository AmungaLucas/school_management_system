/**
 * SchoolManSys - identity service (Documents 04 and 22 §11.2).
 *
 * Staff/parent invitations (token hash only), membership lifecycle, role
 * assignment and the audit trail reader. Every authenticated function follows
 * the tenancy contract:
 *   1. guard permission from the tenant context
 *   2. validate input (pure validators)
 *   3. scope every query to ctx.tenantId (list) or assert on read/write-by-id
 *   4. write an audit entry for state changes
 *
 * The single exception is acceptInvitation: it is a PRE-AUTH flow keyed by a
 * one-time token, so it takes no TenantContext and derives tenantId (and
 * schoolId) from the Invitation row itself.
 *
 * Security invariants:
 *   - the raw invitation token exists only in the return value of
 *     inviteMember (one-time display); the database stores sha256(token) and
 *     audit payloads never contain token material;
 *   - passwords are stored only as `scrypt:<saltHex>:<hashHex>` in
 *     UserCredential - never in plaintext, never on the User row;
 *   - audit-reading never writes audit rows.
 *
 * Database access goes through the IdentityDb interface so the service is
 * unit-testable with an in-memory mock and, in the app, implemented with
 * PrismaClient. Row shapes mirror prisma/schema.prisma models 1:1.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import { ConflictError, NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";
import {
  assertSameTenant,
  requirePermission,
  scopedTenantWhere,
} from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";

import {
  validateAcceptInvitationInput,
  validateAuditFilter,
  validateInviteInput,
  validateMembershipListFilter,
  validateMembershipStatusInput,
  validateRevokeInvitationInput,
  validateRoleAssignmentInput,
  type AcceptInvitationInput,
  type AuditFilterInput,
  type InvitationTypeValue,
  type InviteMemberInput,
  type MembershipStatusValue,
  type MembershipTargetStatus,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface UserRow {
  id: string;
  email: string;
  phoneNumber?: string | null;
  fullName: string;
  status: "PENDING_ACTIVATION" | "ACTIVE" | "SUSPENDED" | "ARCHIVED";
  isPlatformAdmin: boolean;
  emailVerifiedAt?: Date | null;
  lastLoginAt?: Date | null;
  createdAt: Date;
}

export interface UserCredentialRow {
  id: string;
  userId: string;
  passwordHash: string; // `scrypt:<saltHex>:<hashHex>` - never plaintext
  passwordUpdatedAt: Date;
  failedAttempts: number;
  lockedUntil?: Date | null;
}

export interface SchoolMembershipRow {
  id: string;
  userId: string;
  tenantId: string;
  schoolId?: string | null;
  status: MembershipStatusValue;
  invitedAt: Date;
  activatedAt?: Date | null;
  suspendedAt?: Date | null;
  terminatedAt?: Date | null;
}

export interface RoleRow {
  id: string;
  code: string; // e.g. SCHOOL_OWNER
  name: string;
  description?: string | null;
  isSystem: boolean;
}

export interface MembershipRoleRow {
  id: string;
  membershipId: string;
  roleId: string;
}

export interface InvitationRow {
  id: string;
  tenantId: string;
  schoolId?: string | null;
  type: InvitationTypeValue;
  email: string;
  tokenHash: string; // sha256 of the raw token - the raw token is never stored
  roleId?: string | null;
  status: "PENDING" | "ACCEPTED" | "EXPIRED" | "REVOKED";
  invitedByUserId?: string | null;
  expiresAt: Date;
  acceptedAt?: Date | null;
  revokedAt?: Date | null;
  createdAt: Date;
}

export interface AuditLogRow {
  id: string;
  tenantId?: string | null;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  beforeData?: unknown;
  afterData?: unknown;
  ipAddress?: string | null;
  userAgent?: string | null;
  createdAt: Date;
}

/** Membership list row as a Prisma `include` would return it. */
export interface MembershipListRow extends SchoolMembershipRow {
  user: { id: string; email: string; fullName: string; status: string };
  roleCodes: string[];
}

export interface IdentityAuditEntry {
  tenantId: string;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string;
  beforeData?: unknown;
  afterData?: unknown;
  ipAddress?: string;
  userAgent?: string;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

export interface IdentityDb {
  // Roles
  findRole(roleId: string): Promise<RoleRow | null>;
  /** Role picker: all catalog roles (system roles only in MVP). */
  listRoles(): Promise<RoleRow[]>;

  // Invitations
  findInvitationById(id: string): Promise<InvitationRow | null>;
  findInvitationByTokenHash(tokenHash: string): Promise<InvitationRow | null>;
  findPendingInvitationByEmail(
    tenantId: string,
    email: string,
    type: InvitationTypeValue,
  ): Promise<InvitationRow | null>;
  createInvitation(data: {
    tenantId: string;
    schoolId?: string | null;
    type: InvitationTypeValue;
    email: string;
    tokenHash: string;
    roleId?: string | null;
    status: "PENDING";
    invitedByUserId?: string | null;
    expiresAt: Date;
  }): Promise<InvitationRow>;
  markInvitationAccepted(id: string, acceptedAt: Date): Promise<void>;
  markInvitationRevoked(id: string, revokedAt: Date): Promise<void>;
  /** Pending invitations table with revoke (screen contract). */
  listInvitations(tenantId: string, status?: string): Promise<InvitationRow[]>;

  // Users & credentials
  findUserByEmail(email: string): Promise<UserRow | null>;
  createUser(data: {
    email: string;
    fullName: string;
    status: "ACTIVE";
    isPlatformAdmin: boolean;
    emailVerifiedAt: Date;
  }): Promise<UserRow>;
  /** Insert-or-update the UserCredential row; passwordHash is already hashed. */
  upsertCredential(userId: string, passwordHash: string): Promise<void>;

  // Memberships (unique per @@unique([userId, tenantId]))
  findMembershipById(id: string): Promise<SchoolMembershipRow | null>;
  findMembershipByUserAndTenant(userId: string, tenantId: string): Promise<SchoolMembershipRow | null>;
  createMembership(data: {
    userId: string;
    tenantId: string;
    schoolId?: string | null;
    status: "ACTIVE";
    invitedAt: Date;
    activatedAt: Date;
  }): Promise<SchoolMembershipRow>;
  updateMembershipStatus(
    id: string,
    status: MembershipStatusValue,
    stamps: { activatedAt?: Date; suspendedAt?: Date; terminatedAt?: Date },
  ): Promise<void>;
  /** ACTIVE memberships in the tenant whose roles include SCHOOL_OWNER. */
  countActiveOwnerMemberships(tenantId: string): Promise<number>;
  listMemberships(where: {
    tenantId: string;
    status?: string;
    skip: number;
    take: number;
  }): Promise<{ rows: MembershipListRow[]; total: number }>;

  // Membership roles (unique per @@unique([membershipId, roleId]))
  findMembershipRole(membershipId: string, roleId: string): Promise<MembershipRoleRow | null>;
  createMembershipRole(membershipId: string, roleId: string): Promise<void>;
  deleteMembershipRole(membershipId: string, roleId: string): Promise<void>;
  listMembershipRoleCodes(membershipId: string): Promise<string[]>;

  // Audit trail
  writeAudit(entry: IdentityAuditEntry): Promise<void>;
  listAudit(where: {
    tenantId: string;
    entityType?: string;
    actorUserId?: string;
    skip: number;
    take: number;
  }): Promise<{ rows: AuditLogRow[]; total: number }>;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

/** sha256 hex of the raw token - the ONLY form of the token ever persisted. */
function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * scrypt password hash: 16-byte random salt, node defaults (N=16384, r=8,
 * p=1), 64-byte derived key, stored as `scrypt:<saltHex>:<hashHex>`.
 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, 64);
  return `scrypt:${salt.toString("hex")}:${derived.toString("hex")}`;
}

/**
 * Constant-time scrypt verification — the Auth.js Credentials authorize
 * callback uses this (route-handlers.md §1). Mirrors hashPassword's
 * derivation; a malformed stored value fails closed instead of throwing
 * into the request path.
 */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1]!, "hex");
  const expected = Buffer.from(parts[2]!, "hex");
  const derived = scryptSync(password, salt, expected.length);
  return expected.length === derived.length && timingSafeEqual(expected, derived);
}

function toInvitationPublic(invitation: InvitationRow): Record<string, unknown> {
  return {
    id: invitation.id,
    tenantId: invitation.tenantId,
    type: invitation.type,
    email: invitation.email,
    roleId: invitation.roleId ?? null,
    status: invitation.status,
    invitedByUserId: invitation.invitedByUserId ?? null,
    expiresAt: invitation.expiresAt,
    createdAt: invitation.createdAt,
  };
}

export interface InviteMemberResult {
  id: string;
  type: InvitationTypeValue;
  email: string;
  roleId?: string | null;
  status: "PENDING";
  expiresAt: Date;
  /** Raw one-time token: show once, never persist, never log. */
  token: string;
}

export interface AcceptInvitationResult {
  invitation: { id: string; status: "ACCEPTED"; acceptedAt: Date };
  user: { id: string; email: string; fullName: string; status: string; created: boolean };
  membership: { id: string; tenantId: string; status: "ACTIVE"; activatedAt: Date };
}

/** Legal target transitions for setMembershipStatus. */
const MEMBERSHIP_TRANSITIONS: Record<MembershipTargetStatus, MembershipStatusValue[]> = {
  ACTIVE: ["INVITED", "PENDING_ACTIVATION", "SUSPENDED"],
  SUSPENDED: ["ACTIVE"],
  REVOKED: ["ACTIVE", "SUSPENDED"],
};

// ── Invitations ──────────────────────────────────────────────────────────────

/**
 * Create a staff or parent invitation. Returns the RAW token for one-time
 * display to the inviting admin; only sha256(token) reaches the database and
 * the audit payload carries email + expiry but no token material.
 */
export async function inviteMember(
  ctx: TenantContext,
  db: IdentityDb,
  raw: InviteMemberInput,
): Promise<InviteMemberResult> {
  requirePermission(ctx, "identity.invitations.manage");

  const validation = validateInviteInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  if (data.roleId) {
    const role = await db.findRole(data.roleId);
    if (!role) throw new NotFoundError("Role");
  }

  const clash = await db.findPendingInvitationByEmail(ctx.tenantId, data.email, data.type);
  if (clash) {
    throw new ConflictError(
      `A pending ${data.type.toLowerCase()} invitation for ${data.email} already exists`,
    );
  }

  // Raw token: 32 random bytes, url-safe (43 chars). Only its sha256 hex is
  // stored in Invitation.tokenHash.
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + data.expiresInDays * 24 * 60 * 60 * 1000);

  const invitation = await db.createInvitation({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    type: data.type,
    email: data.email,
    tokenHash: sha256Hex(token),
    roleId: data.roleId ?? null,
    status: "PENDING",
    invitedByUserId: ctx.userId,
    expiresAt,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "identity.invitation_created",
    entityType: "Invitation",
    entityId: invitation.id,
    afterData: {
      type: data.type,
      email: data.email,
      roleId: data.roleId ?? null,
      expiresInDays: data.expiresInDays,
      expiresAt: expiresAt.toISOString(),
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return {
    id: invitation.id,
    type: invitation.type,
    email: invitation.email,
    roleId: invitation.roleId ?? null,
    status: "PENDING",
    expiresAt: invitation.expiresAt,
    token,
  };
}

/** Revoke a PENDING invitation. Accepted/expired invitations cannot be revoked. */
export async function revokeInvitation(
  ctx: TenantContext,
  db: IdentityDb,
  raw: { invitationId: string; reason?: string },
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "identity.invitations.manage");

  const validation = validateRevokeInvitationInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const invitation = await db.findInvitationById(data.invitationId);
  if (!invitation) throw new NotFoundError("Invitation");
  assertSameTenant(ctx, invitation.tenantId);

  if (invitation.status !== "PENDING") {
    throw new ConflictError(
      `Only pending invitations can be revoked (current status: ${invitation.status})`,
    );
  }

  const revokedAt = new Date();
  await db.markInvitationRevoked(invitation.id, revokedAt);

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "identity.invitation_revoked",
    entityType: "Invitation",
    entityId: invitation.id,
    beforeData: { status: invitation.status, email: invitation.email },
    afterData: { status: "REVOKED", reason: data.reason ?? null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { id: invitation.id, email: invitation.email, status: "REVOKED", revokedAt };
}

/**
 * Accept an invitation - PUBLIC pre-auth flow, no tenant context and no
 * permission check. The tenant (and school) come from the Invitation row
 * found by sha256(token): this is the ONLY place in the platform where
 * tenantId is not taken from the request context.
 *
 * Find-or-create the User by the invitation email, set the scrypt credential
 * when a password is supplied, create or activate the SchoolMembership
 * (mirroring @@unique([userId, tenantId])), attach the invited role, mark the
 * invitation ACCEPTED and audit it.
 */
export async function acceptInvitation(
  db: IdentityDb,
  raw: AcceptInvitationInput,
): Promise<AcceptInvitationResult> {
  const validation = validateAcceptInvitationInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const invitation = await db.findInvitationByTokenHash(sha256Hex(data.token));
  if (!invitation) throw new NotFoundError("Invitation");

  if (invitation.status === "ACCEPTED") {
    throw new ConflictError("This invitation has already been accepted");
  }
  if (invitation.status === "REVOKED") {
    throw new ConflictError("This invitation has been revoked");
  }
  if (invitation.status === "EXPIRED" || invitation.expiresAt.getTime() <= Date.now()) {
    // Expiry is enforced at accept time (no background expiry job in the MVP).
    throw new ConflictError("This invitation has expired");
  }

  // Pre-auth exception: tenant/school identity lives on the invitation row.
  const tenantId = invitation.tenantId;
  const now = new Date();

  // One authentication identity per person: email is globally unique (User.email @unique).
  let user = await db.findUserByEmail(invitation.email);
  const userCreated = !user;
  if (!user) {
    user = await db.createUser({
      email: invitation.email,
      fullName: data.fullName ?? invitation.email.split("@")[0] ?? invitation.email,
      status: "ACTIVE",
      isPlatformAdmin: false,
      emailVerifiedAt: now,
    });
  }
  if (data.password) {
    await db.upsertCredential(user.id, hashPassword(data.password));
  }

  let membership = await db.findMembershipByUserAndTenant(user.id, tenantId);
  if (!membership) {
    membership = await db.createMembership({
      userId: user.id,
      tenantId,
      schoolId: invitation.schoolId ?? null,
      status: "ACTIVE",
      invitedAt: now,
      activatedAt: now,
    });
  } else if (membership.status === "INVITED" || membership.status === "PENDING_ACTIVATION") {
    await db.updateMembershipStatus(membership.id, "ACTIVE", { activatedAt: now });
    membership = { ...membership, status: "ACTIVE", activatedAt: now };
  } else if (membership.status === "ACTIVE") {
    throw new ConflictError("This user already has an active membership in this school");
  } else {
    // SUSPENDED / REVOKED / ARCHIVED: acceptance must not resurrect access -
    // admins use setMembershipStatus (see CONTRACT.md lifecycle notes).
    throw new ConflictError(
      `Membership is ${membership.status} and cannot be activated by invitation`,
    );
  }

  if (invitation.roleId) {
    const role = await db.findRole(invitation.roleId);
    if (!role) throw new NotFoundError("Role");
    const existingLink = await db.findMembershipRole(membership.id, role.id);
    if (!existingLink) {
      await db.createMembershipRole(membership.id, role.id); // idempotent on re-accept races
    }
  }

  const acceptedAt = new Date();
  await db.markInvitationAccepted(invitation.id, acceptedAt);

  await db.writeAudit({
    tenantId,
    actorUserId: user.id,
    action: "identity.invitation_accepted",
    entityType: "Invitation",
    entityId: invitation.id,
    afterData: {
      email: invitation.email,
      type: invitation.type,
      userId: user.id,
      membershipId: membership.id,
      userCreated,
    },
  });

  return {
    invitation: { id: invitation.id, status: "ACCEPTED", acceptedAt },
    user: {
      id: user.id,
      email: user.email,
      fullName: user.fullName,
      status: user.status,
      created: userCreated,
    },
    membership: { id: membership.id, tenantId, status: "ACTIVE", activatedAt: membership.activatedAt ?? acceptedAt },
  };
}

// ── Memberships ──────────────────────────────────────────────────────────────

/** Tenant-scoped membership listing (staff directory / parents). */
export async function listMemberships(
  ctx: TenantContext,
  db: IdentityDb,
  filter: { status?: string; page?: number; pageSize?: number },
): Promise<{ rows: MembershipListRow[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "identity.memberships.view");

  const validation = validateMembershipListFilter(filter);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const { status, page, pageSize } = validation.value;

  const result = await db.listMemberships({
    ...scopedTenantWhere(ctx),
    status,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows, total: result.total, page, pageSize };
}

/**
 * Activate / suspend / revoke a membership. Refuses self-management and the
 * last-owner removal (see MEMBERSHIP_TRANSITIONS and CONTRACT.md).
 */
export async function setMembershipStatus(
  ctx: TenantContext,
  db: IdentityDb,
  raw: { membershipId: string; status: string; reason?: string },
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "identity.memberships.manage");

  const validation = validateMembershipStatusInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const membership = await db.findMembershipById(data.membershipId);
  if (!membership) throw new NotFoundError("Membership");
  assertSameTenant(ctx, membership.tenantId);

  if (membership.id === ctx.membershipId || membership.userId === ctx.userId) {
    throw new ConflictError("You cannot manage your own membership");
  }

  if (!MEMBERSHIP_TRANSITIONS[data.status].includes(membership.status)) {
    throw new ConflictError(
      `Cannot change membership from ${membership.status} to ${data.status}`,
    );
  }
  const fromStatus = membership.status; // snapshot before the update - the db port may hand back a live row

  if (
    (data.status === "SUSPENDED" || data.status === "REVOKED") &&
    membership.status === "ACTIVE"
  ) {
    const roleCodes = await db.listMembershipRoleCodes(membership.id);
    if (roleCodes.includes("SCHOOL_OWNER")) {
      const activeOwners = await db.countActiveOwnerMemberships(ctx.tenantId);
      if (activeOwners <= 1) {
        throw new ConflictError(
          "This is the last SCHOOL_OWNER of this school - assign another SCHOOL_OWNER first",
        );
      }
    }
  }

  const now = new Date();
  await db.updateMembershipStatus(membership.id, data.status, {
    activatedAt: data.status === "ACTIVE" ? now : undefined,
    suspendedAt: data.status === "SUSPENDED" ? now : undefined,
    terminatedAt: data.status === "REVOKED" ? now : undefined,
  });

  const action =
    data.status === "ACTIVE"
      ? "identity.membership_activated"
      : data.status === "SUSPENDED"
        ? "identity.membership_suspended"
        : "identity.membership_revoked";
  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action,
    entityType: "SchoolMembership",
    entityId: membership.id,
    beforeData: { status: fromStatus, reason: data.reason ?? null },
    afterData: { status: data.status, reason: data.reason ?? null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { id: membership.id, userId: membership.userId, status: data.status, reason: data.reason ?? null };
}

// ── Roles ────────────────────────────────────────────────────────────────────

/** Assign a system role to a membership (custom roles are post-MVP). */
export async function assignRole(
  ctx: TenantContext,
  db: IdentityDb,
  raw: { membershipId: string; roleId: string },
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "identity.roles.manage");

  const validation = validateRoleAssignmentInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const membership = await db.findMembershipById(data.membershipId);
  if (!membership) throw new NotFoundError("Membership");
  assertSameTenant(ctx, membership.tenantId);

  const role = await db.findRole(data.roleId);
  if (!role) throw new NotFoundError("Role");
  if (!role.isSystem) {
    throw new ConflictError("Custom roles are not available in the MVP - assign a system role");
  }

  const existing = await db.findMembershipRole(membership.id, role.id);
  if (existing) {
    throw new ConflictError("This role is already assigned to the membership");
  }

  await db.createMembershipRole(membership.id, role.id);

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "identity.role_assigned",
    entityType: "SchoolMembership",
    entityId: membership.id,
    afterData: { membershipId: membership.id, roleId: role.id, roleCode: role.code, userId: membership.userId },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { membershipId: membership.id, roleId: role.id, roleCode: role.code };
}

/** Remove a role from a membership; respects the last-owner protection rule. */
export async function removeRole(
  ctx: TenantContext,
  db: IdentityDb,
  raw: { membershipId: string; roleId: string },
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "identity.roles.manage");

  const validation = validateRoleAssignmentInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const membership = await db.findMembershipById(data.membershipId);
  if (!membership) throw new NotFoundError("Membership");
  assertSameTenant(ctx, membership.tenantId);

  const role = await db.findRole(data.roleId);
  if (!role) throw new NotFoundError("Role");

  const link = await db.findMembershipRole(membership.id, role.id);
  if (!link) throw new NotFoundError("Role assignment");

  if (role.code === "SCHOOL_OWNER" && membership.status === "ACTIVE") {
    const activeOwners = await db.countActiveOwnerMemberships(membership.tenantId);
    if (activeOwners <= 1) {
      throw new ConflictError(
        "This is the last SCHOOL_OWNER of this school - assign another SCHOOL_OWNER first",
      );
    }
  }

  await db.deleteMembershipRole(membership.id, role.id);

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "identity.role_removed",
    entityType: "SchoolMembership",
    entityId: membership.id,
    beforeData: { membershipId: membership.id, roleId: role.id, roleCode: role.code, userId: membership.userId },
    afterData: { roleCode: null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { membershipId: membership.id, roleId: role.id, roleCode: role.code, removed: true };
}

// ── Audit trail ──────────────────────────────────────────────────────────────

/**
 * Read the tenant audit trail, newest first. Reading never writes an audit
 * entry (no identity.audit.readed noise in the trail).
 */
export async function listAuditTrail(
  ctx: TenantContext,
  db: IdentityDb,
  filter: AuditFilterInput,
): Promise<{ rows: AuditLogRow[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "identity.audit.view");

  const validation = validateAuditFilter(filter);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const { entityType, actorUserId, page, pageSize } = validation.value;

  const result = await db.listAudit({
    ...scopedTenantWhere(ctx),
    entityType,
    actorUserId,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows, total: result.total, page, pageSize };
}

// ── Convenience wrapper ──────────────────────────────────────────────────────

/** Bind ctx + db once so handlers can call `identity.invite(input)`. */
export function makeIdentityService(ctxProvider: () => TenantContext, db: IdentityDb) {
  return {
    invite: (input: InviteMemberInput) => inviteMember(ctxProvider(), db, input),
    revokeInvitation: (input: { invitationId: string; reason?: string }) =>
      revokeInvitation(ctxProvider(), db, input),
    acceptInvitation: (input: AcceptInvitationInput) => acceptInvitation(db, input),
    listMemberships: (filter: Parameters<typeof listMemberships>[2]) =>
      listMemberships(ctxProvider(), db, filter),
    setMembershipStatus: (input: { membershipId: string; status: string; reason?: string }) =>
      setMembershipStatus(ctxProvider(), db, input),
    assignRole: (input: { membershipId: string; roleId: string }) =>
      assignRole(ctxProvider(), db, input),
    removeRole: (input: { membershipId: string; roleId: string }) =>
      removeRole(ctxProvider(), db, input),
    listAuditTrail: (filter: AuditFilterInput) => listAuditTrail(ctxProvider(), db, filter),
  };
}
