/**
 * SchoolManSys - identity module validators (Documents 04 and 22 §11.2).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`. Covers
 * invitation creation, invitation acceptance (pre-auth), membership status
 * actions, role assignment and audit-trail filters. Hashing does NOT live
 * here - the service owns node:crypto (token sha256, scrypt passwords) so
 * every validator stays pure and trivially testable.
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

export type InvitationTypeValue = "STAFF" | "PARENT";
export type InvitationStatusValue = "PENDING" | "ACCEPTED" | "EXPIRED" | "REVOKED";
export type MembershipStatusValue =
  | "INVITED"
  | "PENDING_ACTIVATION"
  | "ACTIVE"
  | "SUSPENDED"
  | "REVOKED"
  | "ARCHIVED";
/** Statuses an operator may set through setMembershipStatus. */
export type MembershipTargetStatus = "ACTIVE" | "SUSPENDED" | "REVOKED";

const INVITATION_TYPES: InvitationTypeValue[] = ["STAFF", "PARENT"];
const MEMBERSHIP_STATUSES: MembershipStatusValue[] = [
  "INVITED", "PENDING_ACTIVATION", "ACTIVE", "SUSPENDED", "REVOKED", "ARCHIVED",
];
const MEMBERSHIP_TARGETS: MembershipTargetStatus[] = ["ACTIVE", "SUSPENDED", "REVOKED"];

/**
 * RFC-ish email: pragmatic subset of RFC 5322/5321 for MVP intake - one @,
 * no whitespace, non-empty local part, domain with at least one dot and no
 * leading/trailing hyphen in labels. RFC 5321 length cap of 254.
 */
const EMAIL_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;
const NAME_PATTERN = /^[\p{L}][\p{L}\p{M}'’\- ]*$/u;

/** Trim + lowercase; the canonical form used for lookup and storage. */
export function normalizeEmail(raw: string): string {
  return String(raw ?? "").trim().toLowerCase();
}

function optionalText(raw: unknown, maxLen: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const value = String(raw).trim();
  return value === "" ? undefined : value.slice(0, maxLen + 1); // length-checked by caller
}

// ── Invitation creation ──────────────────────────────────────────────────────

export interface InviteMemberInput {
  type: string;
  email: string;
  roleId?: string;
  expiresInDays?: number;
}

export interface NormalizedInviteInput {
  type: InvitationTypeValue;
  email: string;
  roleId?: string;
  expiresInDays: number;
}

export function validateInviteInput(raw: InviteMemberInput): ValidationResult<NormalizedInviteInput> {
  const errors: FieldError[] = [];

  if (!INVITATION_TYPES.includes(raw.type as InvitationTypeValue)) {
    errors.push({ field: "type", message: "Invitation type must be STAFF or PARENT" });
  }

  const email = normalizeEmail(String(raw.email ?? ""));
  if (!email) {
    errors.push({ field: "email", message: "Email address is required" });
  } else if (email.length > 254) {
    errors.push({ field: "email", message: "Email address is too long" });
  } else if (!EMAIL_PATTERN.test(email)) {
    errors.push({ field: "email", message: "Enter a valid email address, e.g. name@school.ac.ke" });
  }

  let roleId: string | undefined;
  const rawRoleId = optionalText(raw.roleId, 41);
  if (rawRoleId) {
    if (rawRoleId.length > 40) {
      errors.push({ field: "roleId", message: "Keep the role id under 40 characters" });
    } else {
      roleId = rawRoleId;
    }
  }

  let expiresInDays = 7; // MVP default: one week to accept
  if (raw.expiresInDays !== undefined && raw.expiresInDays !== null) {
    const n = Number(raw.expiresInDays);
    if (!Number.isInteger(n) || n < 1 || n > 30) {
      errors.push({ field: "expiresInDays", message: "Expiry must be a whole number of days between 1 and 30" });
    } else {
      expiresInDays = n;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { type: raw.type as InvitationTypeValue, email, roleId, expiresInDays } };
}

// ── Invitation acceptance (pre-auth) ─────────────────────────────────────────

export interface AcceptInvitationInput {
  token: string;
  fullName?: string;
  password?: string;
}

export interface NormalizedAcceptInput {
  token: string;
  fullName?: string;
  password?: string;
}

export function validateAcceptInvitationInput(raw: AcceptInvitationInput): ValidationResult<NormalizedAcceptInput> {
  const errors: FieldError[] = [];

  const token = String(raw.token ?? "").trim();
  if (!token) {
    errors.push({ field: "token", message: "Invitation token is required" });
  } else if (token.length > 200) {
    errors.push({ field: "token", message: "Invitation token is invalid" });
  }

  let fullName: string | undefined;
  const rawFullName = optionalText(raw.fullName, 81);
  if (rawFullName) {
    if (rawFullName.length > 80) {
      errors.push({ field: "fullName", message: "Keep the name under 80 characters" });
    } else if (!NAME_PATTERN.test(rawFullName)) {
      errors.push({ field: "fullName", message: "Letters, spaces, hyphens and apostrophes only" });
    } else {
      fullName = rawFullName.replace(/\s+/g, " ");
    }
  }

  let password: string | undefined;
  if (raw.password !== undefined && raw.password !== null && raw.password !== "") {
    const value = String(raw.password);
    if (value.length < 8 || value.length > 128) {
      errors.push({ field: "password", message: "Password must be between 8 and 128 characters" });
    } else {
      password = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { token, fullName, password } };
}

// ── Invitation revoke ────────────────────────────────────────────────────────

export interface RevokeInvitationInput {
  invitationId: string;
  reason?: string;
}

export function validateRevokeInvitationInput(
  raw: RevokeInvitationInput,
): ValidationResult<{ invitationId: string; reason?: string }> {
  const errors: FieldError[] = [];

  const invitationId = String(raw.invitationId ?? "").trim();
  if (!invitationId || invitationId.length > 40) {
    errors.push({ field: "invitationId", message: "Invitation id is required" });
  }

  let reason: string | undefined;
  const rawReason = optionalText(raw.reason, 301);
  if (rawReason) {
    if (rawReason.length > 300) {
      errors.push({ field: "reason", message: "Keep the reason under 300 characters" });
    } else {
      reason = rawReason;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { invitationId, reason } };
}

// ── Membership status action ─────────────────────────────────────────────────

export interface MembershipStatusInput {
  membershipId: string;
  status: string;
  reason?: string;
}

export function validateMembershipStatusInput(
  raw: MembershipStatusInput,
): ValidationResult<{ membershipId: string; status: MembershipTargetStatus; reason?: string }> {
  const errors: FieldError[] = [];

  const membershipId = String(raw.membershipId ?? "").trim();
  if (!membershipId || membershipId.length > 40) {
    errors.push({ field: "membershipId", message: "Membership id is required" });
  }

  if (!MEMBERSHIP_TARGETS.includes(raw.status as MembershipTargetStatus)) {
    errors.push({
      field: "status",
      message: `Status must be one of: ${MEMBERSHIP_TARGETS.join(", ")}`,
    });
  }

  let reason: string | undefined;
  const rawReason = optionalText(raw.reason, 301);
  if (rawReason) {
    if (rawReason.length > 300) {
      errors.push({ field: "reason", message: "Keep the reason under 300 characters" });
    } else {
      reason = rawReason;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { membershipId, status: raw.status as MembershipTargetStatus, reason } };
}

// ── Role assignment ──────────────────────────────────────────────────────────

export interface RoleAssignmentInput {
  membershipId: string;
  roleId: string;
}

export function validateRoleAssignmentInput(
  raw: RoleAssignmentInput,
): ValidationResult<{ membershipId: string; roleId: string }> {
  const errors: FieldError[] = [];

  const membershipId = String(raw.membershipId ?? "").trim();
  if (!membershipId || membershipId.length > 40) {
    errors.push({ field: "membershipId", message: "Membership id is required" });
  }

  const roleId = String(raw.roleId ?? "").trim();
  if (!roleId || roleId.length > 40) {
    errors.push({ field: "roleId", message: "Role id is required" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { membershipId, roleId } };
}

// ── Listing filters ──────────────────────────────────────────────────────────

function parsePagination(
  rawPage: unknown,
  rawPageSize: unknown,
  errors: FieldError[],
): { page: number; pageSize: number } {
  let page = 1;
  if (rawPage !== undefined && rawPage !== null && rawPage !== "") {
    const n = Number(rawPage);
    if (!Number.isInteger(n) || n < 1) {
      errors.push({ field: "page", message: "Page must be a whole number of at least 1" });
    } else {
      page = n;
    }
  }
  let pageSize = 20;
  if (rawPageSize !== undefined && rawPageSize !== null && rawPageSize !== "") {
    const n = Number(rawPageSize);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      errors.push({ field: "pageSize", message: "Page size must be between 1 and 100" });
    } else {
      pageSize = n;
    }
  }
  return { page, pageSize };
}

export function validateMembershipListFilter(
  raw: { status?: string; page?: number; pageSize?: number },
): ValidationResult<{ status?: MembershipStatusValue; page: number; pageSize: number }> {
  const errors: FieldError[] = [];

  let status: MembershipStatusValue | undefined;
  if (raw.status !== undefined && raw.status !== null && raw.status !== "") {
    if (!MEMBERSHIP_STATUSES.includes(raw.status as MembershipStatusValue)) {
      errors.push({ field: "status", message: "Unknown membership status filter" });
    } else {
      status = raw.status as MembershipStatusValue;
    }
  }

  const pagination = parsePagination(raw.page, raw.pageSize, errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { status, ...pagination } };
}

export interface AuditFilterInput {
  entityType?: string;
  actorUserId?: string;
  page?: number;
  pageSize?: number;
}

export function validateAuditFilter(
  raw: AuditFilterInput,
): ValidationResult<{ entityType?: string; actorUserId?: string; page: number; pageSize: number }> {
  const errors: FieldError[] = [];

  let entityType: string | undefined;
  const rawEntityType = optionalText(raw.entityType, 81);
  if (rawEntityType) {
    if (rawEntityType.length > 80) {
      errors.push({ field: "entityType", message: "Keep the entity type under 80 characters" });
    } else {
      entityType = rawEntityType;
    }
  }

  let actorUserId: string | undefined;
  const rawActor = optionalText(raw.actorUserId, 41);
  if (rawActor) {
    if (rawActor.length > 40) {
      errors.push({ field: "actorUserId", message: "Keep the actor id under 40 characters" });
    } else {
      actorUserId = rawActor;
    }
  }

  const pagination = parsePagination(raw.page, raw.pageSize, errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { entityType, actorUserId, ...pagination } };
}

export type PasswordValidation = { ok: false; errors: { field: string; message: string }[] } | { ok: true; value: string };

export function validatePasswordInput(password: string): PasswordValidation {
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    return { ok: false, errors: [{ field: "password", message: "Password must be between 8 and 128 characters" }] };
  }
  return { ok: true, value: password };
}
