/**
 * SchoolManSys - learners service (Documents 02, 04 and 22 §11.4).
 *
 * The first learner-facing module: registration, listing, read and archival.
 * Every function follows the tenancy contract:
 *   1. guard permission from the tenant context
 *   2. validate input (pure validators)
 *   3. scope every query to ctx.tenantId (list) or assert on read/write-by-id
 *   4. write an audit entry for state changes
 *
 * Database access goes through the LearnersDb interface so the service is
 * unit-testable with an in-memory mock and, in the app, implemented with
 * PrismaClient. Row shapes mirror prisma/schema.prisma models 1:1.
 */
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  type FieldError,
} from "../../lib/tenancy/errors.ts";
import {
  assertSameTenant,
  requirePermission,
  scopedTenantWhere,
} from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";

import {
  validateArchiveLearnerInput,
  validateRegisterLearnerInput,
  type ArchiveLearnerInput,
  type RegisterLearnerInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface LearnerRow {
  id: string;
  tenantId: string;
  schoolId: string;
  admissionNumber: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
  dateOfBirth?: Date | null;
  gender?: "MALE" | "FEMALE" | "OTHER" | null;
  status: "ACTIVE" | "GRADUATED" | "TRANSFERRED_OUT" | "WITHDRAWN" | "ARCHIVED";
  admissionDate?: Date | null;
  createdAt: Date;
}

export interface EnrolmentRow {
  id: string;
  tenantId: string;
  schoolId: string;
  learnerId: string;
  classGroupId: string;
  academicYearId: string;
  status: "ACTIVE" | "TRANSFERRED_OUT" | "COMPLETED" | "WITHDRAWN";
  enrolmentDate: Date;
}

export interface GuardianRow {
  id: string;
  tenantId: string;
  schoolId: string;
  firstName: string;
  lastName: string;
  phoneNumber?: string | null;
}

export interface AuditEntry {
  tenantId: string;
  actorUserId: string;
  action: string;
  entityType: string;
  entityId?: string;
  beforeData?: unknown;
  afterData?: unknown;
  ipAddress?: string;
  userAgent?: string;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

export interface LearnersDb {
  findClassGroup(tenantId: string, classGroupId: string): Promise<{ id: string; academicYearId: string; name: string } | null>;
  findLearnerById(id: string): Promise<LearnerRow | null>;
  findLearnerByAdmission(tenantId: string, admissionNumber: string): Promise<LearnerRow | null>;
  countLearners(tenantId: string): Promise<number>;
  listLearners(where: { tenantId: string; status?: string; classGroupId?: string; search?: string; skip: number; take: number }): Promise<{ rows: LearnerRow[]; total: number }>;
  createLearner(data: Omit<LearnerRow, "id" | "createdAt">): Promise<LearnerRow>;
  updateLearnerStatus(id: string, status: LearnerRow["status"]): Promise<void>;
  createEnrolment(data: Omit<EnrolmentRow, "id">): Promise<EnrolmentRow>;
  withdrawEnrolments(tenantId: string, learnerId: string, status: EnrolmentRow["status"]): Promise<void>;
  findGuardian(tenantId: string, guardianId: string): Promise<GuardianRow | null>;
  createGuardian(data: Omit<GuardianRow, "id">): Promise<GuardianRow>;
  createGuardianLink(data: { tenantId: string; schoolId: string; learnerId: string; guardianId: string; relationship: string; isPrimaryContact: boolean; accessLevel: string }): Promise<void>;
  createIdentifier(data: { tenantId: string; learnerId: string; type: string; identifierValue: string; issuedBy?: string }): Promise<void>;
  writeAudit(entry: AuditEntry): Promise<void>;
}

// ── Service operations ───────────────────────────────────────────────────────

function learnerAuditSnapshot(learner: LearnerRow): Record<string, unknown> {
  return {
    id: learner.id,
    admissionNumber: learner.admissionNumber,
    firstName: learner.firstName,
    middleName: learner.middleName ?? null,
    lastName: learner.lastName,
    status: learner.status,
    gender: learner.gender ?? null,
    dateOfBirth: learner.dateOfBirth?.toISOString() ?? null,
  };
}

function toLearnerPublic(learner: LearnerRow): Record<string, unknown> {
  return learnerAuditSnapshot(learner);
}

/**
 * Register a learner directly (also used by admissions conversion).
 * Generates the admission number when the school has not issued one:
 * ADM/<year>/<0001> - per-tenant uniqueness is also enforced by the schema
 * @@unique([tenantId, admissionNumber]) as the final backstop.
 */
export async function registerLearner(
  ctx: TenantContext,
  db: LearnersDb,
  input: RegisterLearnerInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "learners.create");

  const validation = validateRegisterLearnerInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const classGroup = await db.findClassGroup(ctx.tenantId, data.classGroupId);
  if (!classGroup) throw new NotFoundError("Class");

  // Explicit admission number must be free within this tenant.
  if (data.admissionNumber) {
    const clash = await db.findLearnerByAdmission(ctx.tenantId, data.admissionNumber);
    if (clash) {
      throw new ConflictError(`Admission number ${data.admissionNumber} is already in use in this school`);
    }
  }

  const admissionDate = data.admissionDate ?? new Date();
  let admissionNumber = data.admissionNumber;
  if (!admissionNumber) {
    // Generated sequence, retried on the rare concurrent clash.
    const year = admissionDate.getUTCFullYear();
    let seq = (await db.countLearners(ctx.tenantId)) + 1;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const candidate = `ADM/${year}/${String(seq).padStart(4, "0")}`;
      if (!(await db.findLearnerByAdmission(ctx.tenantId, candidate))) {
        admissionNumber = candidate;
        break;
      }
      seq += 1;
    }
    if (!admissionNumber) {
      throw new ConflictError("Could not generate a free admission number - issue one manually");
    }
  }

  const learner = await db.createLearner({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    admissionNumber,
    firstName: data.firstName,
    middleName: data.middleName ?? null,
    lastName: data.lastName,
    dateOfBirth: data.dateOfBirth ?? null,
    gender: data.gender ?? null,
    status: "ACTIVE",
    admissionDate,
  });

  await db.createEnrolment({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    learnerId: learner.id,
    classGroupId: data.classGroupId,
    academicYearId: classGroup.academicYearId,
    status: "ACTIVE",
    enrolmentDate: admissionDate,
  });

  for (const ident of data.identifiers) {
    await db.createIdentifier({ tenantId: ctx.tenantId, learnerId: learner.id, ...ident });
  }

  for (const guardian of data.guardians) {
    let guardianId = guardian.guardianId;
    if (guardianId) {
      const existing = await db.findGuardian(ctx.tenantId, guardianId);
      if (!existing) throw new NotFoundError("Guardian");
    } else {
      const created = await db.createGuardian({
        tenantId: ctx.tenantId,
        schoolId: ctx.schoolId,
        firstName: guardian.firstName!,
        lastName: guardian.lastName!,
        phoneNumber: guardian.phoneNumber ?? null,
      });
      guardianId = created.id;
    }
    await db.createGuardianLink({
      tenantId: ctx.tenantId,
      schoolId: ctx.schoolId,
      learnerId: learner.id,
      guardianId,
      relationship: guardian.relationship,
      isPrimaryContact: guardian.isPrimaryContact,
      accessLevel: guardian.accessLevel,
    });
  }

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "learner.registered",
    entityType: "Learner",
    entityId: learner.id,
    afterData: { ...learnerAuditSnapshot(learner), classGroupId: data.classGroupId },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return toLearnerPublic(learner);
}

/** Tenant-scoped learner listing (rule: every list query spreads scopedTenantWhere). */
export async function listLearners(
  ctx: TenantContext,
  db: LearnersDb,
  filter: { status?: string; classGroupId?: string; search?: string; page?: number; pageSize?: number },
): Promise<{ rows: Record<string, unknown>[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "learners.view");
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const result = await db.listLearners({
    ...scopedTenantWhere(ctx),
    status: filter.status,
    classGroupId: filter.classGroupId,
    search: filter.search?.trim() || undefined,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows.map(toLearnerPublic), total: result.total, page, pageSize };
}

/** Read one learner - permission first, then the anti-IDOR tenant assertion. */
export async function getLearner(
  ctx: TenantContext,
  db: LearnersDb,
  learnerId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "learners.view");
  const learner = await db.findLearnerById(learnerId);
  if (!learner) throw new NotFoundError("Learner");
  assertSameTenant(ctx, learner.tenantId);
  return toLearnerPublic(learner);
}

/** Exit a learner: status change + enrolment withdrawal + before/after audit. */
export async function archiveLearner(
  ctx: TenantContext,
  db: LearnersDb,
  raw: ArchiveLearnerInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "learners.archive");

  const validation = validateArchiveLearnerInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const learner = await db.findLearnerById(data.learnerId);
  if (!learner) throw new NotFoundError("Learner");
  assertSameTenant(ctx, learner.tenantId);

  if (learner.status === "ARCHIVED") {
    throw new ConflictError("This learner is already archived");
  }

  const before = learnerAuditSnapshot(learner);
  await db.updateLearnerStatus(learner.id, data.status);
  await db.withdrawEnrolments(ctx.tenantId, learner.id,
    data.status === "GRADUATED" ? "COMPLETED" : "TRANSFERRED_OUT");

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "learner.status_changed",
    entityType: "Learner",
    entityId: learner.id,
    beforeData: { ...before, reason: data.reason, exitDate: data.exitDate?.toISOString() },
    afterData: { status: data.status, reason: data.reason ?? null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { ...before, status: data.status };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeLearnersService(ctxProvider: () => TenantContext, db: LearnersDb) {
  return {
    register: (input: RegisterLearnerInput) => registerLearner(ctxProvider(), db, input),
    list: (filter: Parameters<typeof listLearners>[2]) => listLearners(ctxProvider(), db, filter),
    get: (learnerId: string) => getLearner(ctxProvider(), db, learnerId),
    archive: (input: ArchiveLearnerInput) => archiveLearner(ctxProvider(), db, input),
  };
}
