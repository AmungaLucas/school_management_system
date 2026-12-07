/**
 * SchoolManSys - password reset (identity): the hashed-token self-recovery
 * flow, mirroring the invitation pattern. Two entry points:
 *
 *   initiatePasswordReset(ctx, db, userId)  - staff action (permission
 *     identity.memberships.manage): creates a single-use token whose SHA-256
 *     hash is stored; the RAW token is returned ONCE for the admin to hand to
 *     the user (no email channel is wired in the MVP - the admin prints or
 *     forwards the link, exactly like invitation tokens today).
 *   performPasswordReset(db, raw, newPassword) - PUBLIC pre-auth action on
 *     /password-reset: validates the token (unused, unexpired), sets the
 *     scrypt credential, marks the token used and audits.
 *
 * Audits use the "system:password-reset" actor sentinel for the public leg.
 */
import { createHash } from "node:crypto";
import { randomBytes } from "node:crypto";
import { IdentityDb, hashPassword } from "./service.ts";
import { ValidationError, NotFoundError, ConflictError } from "../../lib/tenancy/errors.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";
import { validatePasswordInput } from "./validators.ts";

export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // one hour, like invitation links

export interface PasswordResetTokenRow {
  id: string;
  tenantId: string;
  userId: string;
  tokenHash: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface PasswordResetDb extends IdentityDb {
  findUserById(id: string): Promise<{ id: string; tenantId: string | null; email: string; fullName: string; status: string } | null>;
  createPasswordResetToken(data: { tenantId: string; userId: string; tokenHash: string; expiresAt: Date }): Promise<PasswordResetTokenRow>;
  findPasswordResetTokenByHash(tokenHash: string): Promise<PasswordResetTokenRow | null>;
  markPasswordResetTokenUsed(id: string, usedAt: Date): Promise<void>;
  findUserCredentialByUserId(userId: string): Promise<{ userId: string; passwordHash: string } | null>;
  updateCredentialPassword(userId: string, passwordHash: string): Promise<void>;
}

export interface PasswordResetInitiateResult {
  userId: string;
  email: string;
  /** Raw token, shown once - never persisted, never logged. */
  token: string;
  expiresAt: Date;
}

/** Staff action: mint a reset token for a user in this school's tenant. */
export async function initiatePasswordReset(
  ctx: TenantContext,
  db: PasswordResetDb,
  userId: string,
): Promise<PasswordResetInitiateResult> {
  requirePermission(ctx, "identity.memberships.manage");
  if (!userId) {
    throw new ValidationError([{ field: "userId", message: "userId is required" }]);
  }
  const user = await db.findUserById(userId);
  if (!user || (user.tenantId !== null && user.tenantId !== ctx.tenantId)) {
    // Cross-tenant users are reported as not found, never as forbidden.
    throw new NotFoundError("User");
  }
  if (user.status !== "ACTIVE") {
    throw new ConflictError(`Password reset requires an ACTIVE user (current status: ${user.status})`);
  }
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);
  await db.createPasswordResetToken({
    tenantId: ctx.tenantId,
    userId: user.id,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    expiresAt,
  });
  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "identity.password_reset_initiated",
    entityType: "User",
    entityId: user.id,
    afterData: { email: user.email, expiresAt: expiresAt.toISOString() },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });
  return { userId: user.id, email: user.email, token, expiresAt };
}

export interface PasswordResetPerformResult {
  userId: string;
  email: string;
}

/**
 * PUBLIC pre-auth entry point for POST /api/identity/password-reset/accept.
 * Unknown/expired/used tokens all fail with the same NotFoundError so the
 * endpoint cannot be used to probe token validity.
 */
export async function performPasswordReset(
  db: PasswordResetDb,
  raw: { token?: unknown; password?: unknown; fullName?: unknown },
): Promise<PasswordResetPerformResult> {
  const token = typeof raw.token === "string" ? raw.token : "";
  if (!token) {
    throw new ValidationError([{ field: "token", message: "token is required" }]);
  }
  const validation = validatePasswordInput(typeof raw.password === "string" ? raw.password : "");
  if (!validation.ok) throw new ValidationError(validation.errors);

  const tokenHash = createHash("sha256").update(token).digest("hex");
  const row = await db.findPasswordResetTokenByHash(tokenHash);
  if (!row || row.usedAt || row.expiresAt.getTime() <= Date.now()) {
    throw new NotFoundError("Password reset token");
  }

  const user = await db.findUserById(row.userId);
  if (!user || user.status !== "ACTIVE") throw new NotFoundError("Password reset token");

  await db.updateCredentialPassword(user.id, hashPassword(validation.value));
  await db.markPasswordResetTokenUsed(row.id, new Date());
  await db.writeAudit({
    tenantId: row.tenantId,
    actorUserId: "system:password-reset",
    action: "identity.password_reset_completed",
    entityType: "User",
    entityId: user.id,
    afterData: { email: user.email },
  });
  return { userId: user.id, email: user.email };
}
