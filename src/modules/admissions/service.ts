/**
 * SchoolManSys - admissions service (Document 22 §11.5, Document 06).
 *
 * Enquiry pipeline, application review with decision history, and conversion
 * of accepted applications into enrolled learners (the cross-module seam into
 * the learners module - conversion calls the REAL learners service).
 *
 * Tenancy contract per function: guard permission(s) → validate input →
 * scope to ctx.tenantId (list) or assertSameTenant (by-id) → audit.
 *
 * AdmissionsDbPort EXTENDS LearnersDb: conversion calls registerLearner with
 * the same db object, so one adapter must satisfy both ports.
 *
 * Row shapes mirror prisma/schema.prisma 1:1, with documented extensions
 * where the business contract needs columns the schema does not yet define
 * (SCHEMA GAPS, detailed in CONTRACT.md):
 *   1. AdmissionApplication lacks enquiryId, targetClassGroupId, guardianName,
 *      guardianPhone, previousSchool columns - carried as extension fields
 *      on the row/port until the next migration.
 *   2. ApplicationStatus enum lacks CONVERTED (set on conversion) - the
 *      row-level status type is widened here.
 */
import { ConflictError, NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";
import { assertSameTenant, requirePermission, scopedTenantWhere } from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { registerLearner, type AuditEntry, type LearnersDb } from "../learners/service.ts";
import {
  validateCreateApplicationInput, validateCreateEnquiryInput, validateDecideApplicationInput,
  validateProgressEnquiryInput,
  type ApplicationRowStatus, type ApplicationStatus, type CreateApplicationInput,
  type CreateEnquiryInput, type DecideApplicationInput, type DecisionStatus,
  type EnquirySource, type EnquiryStatus, type ProgressEnquiryInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface AdmissionEnquiryRow {
  id: string; tenantId: string; schoolId: string; enquirerName: string; phoneNumber: string;
  email?: string | null; learnerName?: string | null; educationLevelId?: string | null;
  source: EnquirySource; status: EnquiryStatus; notes?: string | null; nextFollowUpAt?: Date | null;
  createdAt: Date; updatedAt: Date;
}

export interface AdmissionApplicationRow {
  id: string; tenantId: string; schoolId: string; applicationNumber: string;
  firstName: string; middleName?: string | null; lastName: string;
  dateOfBirth?: Date | null; gender?: "MALE" | "FEMALE" | "OTHER" | null;
  educationLevelId: string; academicYearId: string;
  /** Prisma enum + "CONVERTED" - see SCHEMA GAP 2 in the header. */
  status: ApplicationRowStatus;
  appliedAt: Date; decidedAt?: Date | null; decisionNotes?: string | null;
  /** The real schema column storing the converted learner (schema line 988). */
  convertedLearnerId?: string | null;
  // Schema-gap extensions (SCHEMA GAP 1): not yet columns in schema.prisma.
  enquiryId?: string | null; targetClassGroupId: string;
  guardianName: string; guardianPhone: string; previousSchool?: string | null;
}

export interface AdmissionDecisionRow {
  id: string; tenantId: string; schoolId: string; applicationId: string;
  decision: DecisionStatus; notes?: string | null;
  decidedAt: Date; decidedByUserId?: string | null;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

export interface ApplicationStatusUpdate {
  status: ApplicationRowStatus;
  decidedAt: Date;
  decisionNotes: string | null;
}

export interface AdmissionsDbPort extends LearnersDb {
  createEnquiry(data: Omit<AdmissionEnquiryRow, "id" | "createdAt" | "updatedAt">): Promise<AdmissionEnquiryRow>;
  findEnquiryById(id: string): Promise<AdmissionEnquiryRow | null>;
  updateEnquiryStatus(id: string, status: EnquiryStatus): Promise<void>;
  listEnquiries(where: { tenantId: string; status?: string; skip: number; take: number }): Promise<{ rows: AdmissionEnquiryRow[]; total: number }>;

  countApplications(tenantId: string): Promise<number>;
  findApplicationByNumber(tenantId: string, applicationNumber: string): Promise<AdmissionApplicationRow | null>;
  findApplicationById(id: string): Promise<AdmissionApplicationRow | null>;
  /** The enquiry→application link (extension column - SCHEMA GAP 1). */
  findApplicationByEnquiry(tenantId: string, enquiryId: string): Promise<AdmissionApplicationRow | null>;
  createApplication(data: Omit<AdmissionApplicationRow, "id" | "appliedAt">): Promise<AdmissionApplicationRow>;
  updateApplicationStatus(id: string, data: ApplicationStatusUpdate): Promise<void>;
  /** Sets convertedLearnerId (real schema column) + status CONVERTED atomically. */
  updateApplicationConversion(id: string, convertedLearnerId: string): Promise<void>;
  listApplications(where: { tenantId: string; status?: string; skip: number; take: number }): Promise<{ rows: AdmissionApplicationRow[]; total: number }>;

  createDecision(data: Omit<AdmissionDecisionRow, "id">): Promise<AdmissionDecisionRow>;
  listDecisionsForApplication(tenantId: string, applicationId: string): Promise<AdmissionDecisionRow[]>;
}

// ── Lifecycles ───────────────────────────────────────────────────────────────
// Enquiry: NEW → FOLLOW_UP → CONVERTED | CLOSED (CLOSED straight from NEW
// covers duplicate/spam walk-ins; CONVERTED additionally requires the
// enquiry to have produced an application; both targets are terminal).
// Application: ACCEPTED / REJECTED / WITHDRAWN (+ CONVERTED) are terminal;
// WITHDRAWN is allowed from every non-terminal state.

const ENQUIRY_TRANSITIONS: Record<string, readonly Exclude<EnquiryStatus, "NEW">[]> = {
  NEW: ["FOLLOW_UP", "CLOSED"],
  FOLLOW_UP: ["CONVERTED", "CLOSED"],
};

const APPLICATION_TRANSITIONS: Record<string, readonly ApplicationStatus[]> = {
  RECEIVED: ["UNDER_REVIEW", "WITHDRAWN"],
  UNDER_REVIEW: ["INTERVIEW_SCHEDULED", "WAITLISTED", "ACCEPTED", "REJECTED", "WITHDRAWN"],
  INTERVIEW_SCHEDULED: ["WAITLISTED", "ACCEPTED", "REJECTED", "WITHDRAWN"],
  WAITLISTED: ["ACCEPTED", "REJECTED", "WITHDRAWN"],
};

const TERMINAL_APPLICATION_STATUSES: readonly ApplicationRowStatus[] = [
  "ACCEPTED", "REJECTED", "WITHDRAWN", "CONVERTED",
];

// ── Snapshots and audit ──────────────────────────────────────────────────────

function enquirySnapshot(e: AdmissionEnquiryRow): Record<string, unknown> {
  return {
    id: e.id, enquirerName: e.enquirerName, phoneNumber: e.phoneNumber,
    email: e.email ?? null, learnerName: e.learnerName ?? null,
    educationLevelId: e.educationLevelId ?? null,
    source: e.source, status: e.status, notes: e.notes ?? null,
    nextFollowUpAt: e.nextFollowUpAt?.toISOString() ?? null,
    createdAt: e.createdAt.toISOString(),
  };
}

function applicationSnapshot(a: AdmissionApplicationRow): Record<string, unknown> {
  return {
    id: a.id, applicationNumber: a.applicationNumber,
    firstName: a.firstName, middleName: a.middleName ?? null, lastName: a.lastName,
    dateOfBirth: a.dateOfBirth?.toISOString() ?? null, gender: a.gender ?? null,
    educationLevelId: a.educationLevelId, academicYearId: a.academicYearId,
    status: a.status, appliedAt: a.appliedAt.toISOString(),
    decidedAt: a.decidedAt?.toISOString() ?? null, decisionNotes: a.decisionNotes ?? null,
    convertedLearnerId: a.convertedLearnerId ?? null, enquiryId: a.enquiryId ?? null,
    targetClassGroupId: a.targetClassGroupId, guardianName: a.guardianName,
    guardianPhone: a.guardianPhone, previousSchool: a.previousSchool ?? null,
  };
}

function decisionSnapshot(d: AdmissionDecisionRow): Record<string, unknown> {
  return {
    id: d.id, applicationId: d.applicationId, decision: d.decision,
    notes: d.notes ?? null, decidedAt: d.decidedAt.toISOString(),
    decidedByUserId: d.decidedByUserId ?? null,
  };
}

/** Build an audit entry with the context's actor metadata (state changes only). */
function auditEntry(
  ctx: TenantContext, action: string, entityType: string, entityId: string,
  beforeData?: unknown, afterData?: unknown,
): AuditEntry {
  return {
    tenantId: ctx.tenantId, actorUserId: ctx.userId, action, entityType, entityId,
    ...(beforeData !== undefined ? { beforeData } : {}),
    ...(afterData !== undefined ? { afterData } : {}),
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
  };
}

/** Fetch an application by id and enforce the anti-IDOR tenant assertion. */
async function loadContextApplication(ctx: TenantContext, db: AdmissionsDbPort, applicationId: string): Promise<AdmissionApplicationRow> {
  const application = await db.findApplicationById(applicationId);
  if (!application) throw new NotFoundError("Admission application");
  assertSameTenant(ctx, application.tenantId);
  return application;
}

/** Generated application number APP/<year>/<seq>; schema @@unique is the backstop. */
async function generateApplicationNumber(tenantId: string, db: AdmissionsDbPort, appliedAt: Date): Promise<string> {
  const year = appliedAt.getUTCFullYear();
  let seq = (await db.countApplications(tenantId)) + 1;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `APP/${year}/${String(seq).padStart(4, "0")}`;
    if (!(await db.findApplicationByNumber(tenantId, candidate))) return candidate;
    seq += 1;
  }
  throw new ConflictError("Could not generate a free application number");
}

// ── Enquiry pipeline ─────────────────────────────────────────────────────────

/** Log a new admission enquiry (status NEW). */
export async function createEnquiry(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  input: CreateEnquiryInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "admissions.enquiries.manage");

  const validation = validateCreateEnquiryInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const enquiry = await db.createEnquiry({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId,
    enquirerName: data.enquirerName, phoneNumber: data.phoneNumber,
    email: data.email ?? null, learnerName: data.learnerName ?? null,
    educationLevelId: data.educationLevelId ?? null,
    source: data.source, status: "NEW",
    notes: data.notes ?? null, nextFollowUpAt: data.nextFollowUpAt ?? null,
  });

  await db.writeAudit(
    auditEntry(ctx, "admission.enquiry_created", "AdmissionEnquiry", enquiry.id, undefined, enquirySnapshot(enquiry)),
  );
  return enquirySnapshot(enquiry);
}

/**
 * Progress an enquiry (before/after audit entry). CONVERTED additionally
 * requires the enquiry to have produced an application (createApplication
 * sets CONVERTED automatically when an application is created from it).
 */
export async function progressEnquiry(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  input: ProgressEnquiryInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "admissions.enquiries.manage");

  const validation = validateProgressEnquiryInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const enquiry = await db.findEnquiryById(data.enquiryId);
  if (!enquiry) throw new NotFoundError("Admission enquiry");
  assertSameTenant(ctx, enquiry.tenantId);

  const allowed = ENQUIRY_TRANSITIONS[enquiry.status] ?? [];
  if (!allowed.includes(data.status as Exclude<EnquiryStatus, "NEW">)) {
    throw new ConflictError(`Cannot progress enquiry from ${enquiry.status} to ${data.status}`);
  }
  if (data.status === "CONVERTED") {
    const application = await db.findApplicationByEnquiry(ctx.tenantId, enquiry.id);
    if (!application) {
      throw new ConflictError("This enquiry has not produced an application yet - it cannot be marked CONVERTED");
    }
  }

  const beforeStatus = enquiry.status; // snapshot: adapters may mutate the row
  await db.updateEnquiryStatus(enquiry.id, data.status);
  const after = enquirySnapshot({ ...enquiry, status: data.status });
  await db.writeAudit(
    auditEntry(ctx, "admission.enquiry_progressed", "AdmissionEnquiry", enquiry.id,
      { status: beforeStatus }, { status: data.status }),
  );
  return after;
}

// ── Applications ─────────────────────────────────────────────────────────────

/**
 * Create an application (status RECEIVED). The target class must exist in the
 * tenant. When an enquiryId is given it must belong to the tenant and is
 * moved to CONVERTED - the enquiry produced an application.
 */
export async function createApplication(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  input: CreateApplicationInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "admissions.applications.create");

  const validation = validateCreateApplicationInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const classGroup = await db.findClassGroup(ctx.tenantId, data.targetClassGroupId);
  if (!classGroup) throw new NotFoundError("Class");

  let enquiry: { id: string; status: EnquiryStatus; tenantId: string } | null = null;
  if (data.enquiryId) {
    const found = await db.findEnquiryById(data.enquiryId);
    if (!found) throw new NotFoundError("Admission enquiry");
    assertSameTenant(ctx, found.tenantId);
    if (found.status === "CONVERTED") {
      throw new ConflictError("This enquiry has already produced an application");
    }
    enquiry = { id: found.id, status: found.status, tenantId: found.tenantId };
  }

  const appliedAt = new Date();
  const applicationNumber = await generateApplicationNumber(ctx.tenantId, db, appliedAt);

  const application = await db.createApplication({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId, applicationNumber,
    firstName: data.firstName, middleName: data.middleName ?? null, lastName: data.lastName,
    dateOfBirth: data.dateOfBirth, gender: data.gender,
    educationLevelId: data.educationLevelId, academicYearId: data.academicYearId,
    status: "RECEIVED", decidedAt: null, decisionNotes: null, convertedLearnerId: null,
    enquiryId: data.enquiryId ?? null, targetClassGroupId: data.targetClassGroupId,
    guardianName: data.guardianName, guardianPhone: data.guardianPhone,
    previousSchool: data.previousSchool ?? null,
  });

  // The enquiry produced an application: NEW/FOLLOW_UP → CONVERTED.
  if (enquiry) await db.updateEnquiryStatus(enquiry.id, "CONVERTED");

  await db.writeAudit(
    auditEntry(ctx, "admission.application_created", "AdmissionApplication", application.id, undefined,
      { ...applicationSnapshot(application), enquiryId: data.enquiryId ?? null }),
  );
  return applicationSnapshot(application);
}

/**
 * Record a review decision: appends an AdmissionDecision row (history is
 * kept, never overwritten) and moves the application status. Terminal
 * applications (ACCEPTED / REJECTED / WITHDRAWN / CONVERTED) accept no
 * further decisions.
 */
export async function decideApplication(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  applicationId: string,
  input: DecideApplicationInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "admissions.applications.decide");

  const validation = validateDecideApplicationInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const application = await loadContextApplication(ctx, db, applicationId);

  if (TERMINAL_APPLICATION_STATUSES.includes(application.status)) {
    throw new ConflictError(
      `Application ${application.applicationNumber} is already ${application.status} - decisions are final`,
    );
  }
  const allowed = APPLICATION_TRANSITIONS[application.status] ?? [];
  if (!allowed.includes(data.decision)) {
    throw new ConflictError(`Cannot decide application from ${application.status} to ${data.decision}`);
  }

  const decidedAt = data.decidedAt ?? new Date();
  const decision = await db.createDecision({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId, applicationId: application.id,
    decision: data.decision, notes: data.notes ?? null, decidedAt,
    decidedByUserId: data.decidedByUserId ?? ctx.userId,
  });

  const beforeStatus = application.status; // snapshot: adapters may mutate the row
  await db.updateApplicationStatus(application.id, {
    status: data.decision,
    decidedAt,
    decisionNotes: data.notes ?? null,
  });

  await db.writeAudit(
    auditEntry(ctx, "admission.decision_recorded", "AdmissionDecision", decision.id,
      { applicationId: application.id, status: beforeStatus },
      { applicationId: application.id, status: data.decision, notes: data.notes ?? null, decidedAt: decidedAt.toISOString() }),
  );

  return { ...decisionSnapshot(decision), applicationStatus: data.decision };
}

/** Decision history for one application, in the order decisions were recorded. */
export async function listApplicationDecisions(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  applicationId: string,
): Promise<Record<string, unknown>[]> {
  requirePermission(ctx, "admissions.applications.view");
  await loadContextApplication(ctx, db, applicationId);
  const decisions = await db.listDecisionsForApplication(ctx.tenantId, applicationId);
  // Recorded (insertion) order - NOT decidedAt order: decisions can be
  // entered with a backdated decidedAt and history must not reorder.
  return decisions.map(decisionSnapshot);
}

// ── Conversion (the learners-module seam) ────────────────────────────────────

/**
 * Convert an ACCEPTED application into an enrolled learner.
 *
 * Requires BOTH admissions.applications.convert AND learners.create. The
 * double guard is deliberate: the action creates a Learner row through the
 * learners service, so the actor must hold the learners-side permission too.
 * Checking it here - before any admissions-side write - returns one clear
 * PERMISSION_DENIED instead of a half-executed conversion (registerLearner's
 * own guard would reject later, after the caller may already have written).
 *
 * Order of operations keeps the seam atomic-in-effect:
 *   1. admissions-side checks (ACCEPTED, not already converted)
 *   2. registerLearner (real learners service: ACTIVE learner + enrolment +
 *      ADM/<year>/<seq> admission number + learner.registered audit)
 *   3. only on success: convertedLearnerId + status CONVERTED + audit
 * A registerLearner failure (e.g. ValidationError) propagates unchanged and
 * the application stays ACCEPTED.
 */
export async function convertApplication(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  applicationId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "admissions.applications.convert");
  requirePermission(ctx, "learners.create"); // second guard - see doc comment

  const application = await loadContextApplication(ctx, db, applicationId);

  if (application.convertedLearnerId || application.status === "CONVERTED") {
    throw new ConflictError("This application has already been converted into a learner");
  }
  if (application.status !== "ACCEPTED") {
    throw new ConflictError(
      `Only ACCEPTED applications can be converted - this application is ${application.status}`,
    );
  }

  // The ACCEPTED decision wrote application.decidedAt; admission falls back
  // to today when no decision date was recorded.
  const admissionDate = (application.decidedAt ?? new Date()).toISOString().slice(0, 10);

  const learner = await registerLearner(ctx, db, {
    firstName: application.firstName,
    lastName: application.lastName,
    dateOfBirth: application.dateOfBirth ? application.dateOfBirth.toISOString().slice(0, 10) : undefined,
    gender: application.gender ?? undefined,
    admissionDate,
    classGroupId: application.targetClassGroupId,
  });

  const learnerId = String(learner.id);
  const admissionNumber = String(learner.admissionNumber);

  await db.updateApplicationConversion(application.id, learnerId);

  await db.writeAudit(
    auditEntry(ctx, "admission.application_converted", "AdmissionApplication", application.id,
      { status: "ACCEPTED" },
      { status: "CONVERTED", learnerId, admissionNumber, applicationNumber: application.applicationNumber }),
  );

  return {
    ...applicationSnapshot({ ...application, status: "CONVERTED", convertedLearnerId: learnerId }),
    learnerId,
    admissionNumber,
  };
}

// ── Queries ──────────────────────────────────────────────────────────────────

/** Tenant-scoped enquiry log (rule: every list query spreads scopedTenantWhere). */
export async function listEnquiries(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  filter: { status?: string; page?: number; pageSize?: number },
): Promise<{ rows: Record<string, unknown>[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "admissions.enquiries.view");
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const result = await db.listEnquiries({
    ...scopedTenantWhere(ctx),
    status: filter.status,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows.map(enquirySnapshot), total: result.total, page, pageSize };
}

/** Tenant-scoped application list. */
export async function listApplications(
  ctx: TenantContext,
  db: AdmissionsDbPort,
  filter: { status?: string; page?: number; pageSize?: number },
): Promise<{ rows: Record<string, unknown>[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "admissions.applications.view");
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const result = await db.listApplications({
    ...scopedTenantWhere(ctx),
    status: filter.status,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows.map(applicationSnapshot), total: result.total, page, pageSize };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeAdmissionsService(ctxProvider: () => TenantContext, db: AdmissionsDbPort) {
  return {
    createEnquiry: (input: CreateEnquiryInput) => createEnquiry(ctxProvider(), db, input),
    progressEnquiry: (input: ProgressEnquiryInput) => progressEnquiry(ctxProvider(), db, input),
    listEnquiries: (filter: Parameters<typeof listEnquiries>[2]) => listEnquiries(ctxProvider(), db, filter),
    createApplication: (input: CreateApplicationInput) => createApplication(ctxProvider(), db, input),
    decideApplication: (applicationId: string, input: DecideApplicationInput) =>
      decideApplication(ctxProvider(), db, applicationId, input),
    listApplicationDecisions: (applicationId: string) =>
      listApplicationDecisions(ctxProvider(), db, applicationId),
    convertApplication: (applicationId: string) => convertApplication(ctxProvider(), db, applicationId),
    listApplications: (filter: Parameters<typeof listApplications>[2]) => listApplications(ctxProvider(), db, filter),
  };
}
