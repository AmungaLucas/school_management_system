/**
 * SchoolManSys - assessment service (Document 22 §11.7; CBE depth post-MVP).
 *
 * Assessment periods per term, mark recording for enrolled learners and the
 * learner assessment report. Every function follows the tenancy contract:
 *   1. guard permission  2. validate input  3. scope/assertSameTenant
 *   4. audit every state change
 *
 * Lifecycle: PLANNED → OPEN → CLOSED, forward only; marks may be entered only
 * while a period is OPEN; re-entering a mark for the same learner + period +
 * learning area updates the existing row (schema
 * @@unique([tenantId, learnerId, learningAreaId, assessmentPeriodId])).
 *
 * Database access goes through the AssessmentDb interface so the service is
 * unit-testable with an in-memory mock and, in the app, implemented with
 * PrismaClient. Row shapes mirror prisma/schema.prisma models 1:1; scores are
 * plain numbers here - the adapter maps them to Decimal(7,2).
 */
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../lib/tenancy/errors.ts";
import {
  assertSameTenant,
  requirePermission,
  scopedTenantWhere,
} from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";

import {
  validateCreatePeriodInput,
  validateEnterMarkInput,
  validateReportFilter,
  type CreatePeriodInput,
  type EnterMarkInput,
  type ReportFilterInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface PeriodRow {
  id: string;
  tenantId: string;
  schoolId: string;
  termId: string;
  name: string;
  startDate: Date;
  endDate: Date;
  status: "PLANNED" | "OPEN" | "CLOSED";
}

export interface RecordRow {
  id: string;
  tenantId: string;
  schoolId: string;
  learnerId: string;
  learningAreaId: string;
  assessmentPeriodId: string;
  score?: number | null;
  grade?: string | null;
  remarks?: string | null;
  recordedByStaffId?: string | null;
  recordedAt: Date;
}

/** Slim lookups over AcademicTerm / LearnerEnrolment / LearningArea. */
export interface TermLookup {
  id: string;
  tenantId: string;
  schoolId: string;
  academicYearId: string;
  startDate: Date;
  endDate: Date;
  status: "PLANNED" | "ACTIVE" | "CLOSED";
}

export interface EnrolmentLookup {
  id: string;
  learnerId: string;
  classGroupId: string;
  academicYearId: string;
  status: "ACTIVE" | "TRANSFERRED_OUT" | "COMPLETED" | "WITHDRAWN";
  enrolmentDate: Date;
}

export interface LearningAreaLookup {
  id: string;
  tenantId: string;
  schoolId: string;
  code: string;
  name: string;
  isCore: boolean;
  isActive: boolean;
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

export interface UpsertRecordData {
  /** Present → update that row; absent → insert (upsert semantics). */
  id?: string;
  tenantId: string;
  schoolId: string;
  learnerId: string;
  learningAreaId: string;
  assessmentPeriodId: string;
  score: number | null;
  grade: string | null;
  remarks: string | null;
  recordedByStaffId: string | null;
  recordedAt: Date;
}

export interface AssessmentDb {
  findTerm(tenantId: string, termId: string): Promise<TermLookup | null>;
  findPeriodById(periodId: string): Promise<PeriodRow | null>;
  findPeriodByTermAndName(tenantId: string, termId: string, name: string): Promise<PeriodRow | null>;
  createPeriod(data: Omit<PeriodRow, "id">): Promise<PeriodRow>;
  /** Marks-entry period selector: periods of the tenant, start-date order. */
  listPeriods(tenantId: string, termId?: string): Promise<PeriodRow[]>;
  updatePeriodStatus(id: string, status: PeriodRow["status"]): Promise<void>;
  findEnrolmentForLearnerInYear(tenantId: string, learnerId: string, academicYearId: string): Promise<EnrolmentLookup | null>;
  findLearningArea(tenantId: string, learningAreaId: string): Promise<LearningAreaLookup | null>;
  findRecord(
    tenantId: string,
    learnerId: string,
    learningAreaId: string,
    assessmentPeriodId: string,
  ): Promise<RecordRow | null>;
  /** Upsert keyed by @@unique([tenantId, learnerId, learningAreaId, assessmentPeriodId]). */
  upsertRecord(data: UpsertRecordData): Promise<RecordRow>;
  /** Records of every learner enrolled in the class group (join via enrolments). */
  listRecordsForClass(where: { tenantId: string; classGroupId: string; periodId: string }): Promise<RecordRow[]>;
  listRecordsForLearner(where: { tenantId: string; learnerId: string; periodId: string }): Promise<RecordRow[]>;
  writeAudit(entry: AuditEntry): Promise<void>;
}

// ── Snapshots ────────────────────────────────────────────────────────────────

function periodSnapshot(period: PeriodRow): Record<string, unknown> {
  return {
    id: period.id,
    tenantId: period.tenantId,
    schoolId: period.schoolId,
    termId: period.termId,
    name: period.name,
    startDate: period.startDate.toISOString(),
    endDate: period.endDate.toISOString(),
    status: period.status,
  };
}

function recordSnapshot(record: RecordRow): Record<string, unknown> {
  return {
    id: record.id,
    tenantId: record.tenantId,
    schoolId: record.schoolId,
    learnerId: record.learnerId,
    learningAreaId: record.learningAreaId,
    assessmentPeriodId: record.assessmentPeriodId,
    score: record.score ?? null,
    grade: record.grade ?? null,
    remarks: record.remarks ?? null,
    recordedByStaffId: record.recordedByStaffId ?? null,
    recordedAt: record.recordedAt.toISOString(),
  };
}

/** Build an audit entry with the context's actor metadata (state changes only). */
function auditEntry(
  ctx: TenantContext,
  action: string,
  entityType: string,
  entityId: string,
  beforeData?: unknown,
  afterData?: unknown,
): AuditEntry {
  return {
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action,
    entityType,
    entityId,
    ...(beforeData !== undefined ? { beforeData } : {}),
    ...(afterData !== undefined ? { afterData } : {}),
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  };
}

/** Fetch a period by id and enforce the anti-IDOR tenant assertion. */
async function loadContextPeriod(ctx: TenantContext, db: AssessmentDb, periodId: string): Promise<PeriodRow> {
  const period = await db.findPeriodById(periodId);
  if (!period) throw new NotFoundError("Assessment period");
  assertSameTenant(ctx, period.tenantId);
  return period;
}

// ── Period lifecycle ─────────────────────────────────────────────────────────

/**
 * Create an assessment period inside a term. The term must exist in the
 * context tenant, the period dates must fall within the term's date range,
 * and the name must be unique within the term
 * (schema @@unique([tenantId, schoolId, termId, name]) as the backstop).
 */
export async function createPeriod(
  ctx: TenantContext,
  db: AssessmentDb,
  input: CreatePeriodInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "assessment.periods.manage");

  const validation = validateCreatePeriodInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const term = await db.findTerm(ctx.tenantId, data.termId);
  if (!term) throw new NotFoundError("Term");
  if (data.startDate.getTime() < term.startDate.getTime() || data.endDate.getTime() > term.endDate.getTime()) {
    throw new ConflictError("Assessment period dates must fall within the term's date range");
  }

  const clash = await db.findPeriodByTermAndName(ctx.tenantId, data.termId, data.name);
  if (clash) {
    throw new ConflictError(`An assessment period named "${data.name}" already exists in this term`);
  }

  const period = await db.createPeriod({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    termId: data.termId,
    name: data.name,
    startDate: data.startDate,
    endDate: data.endDate,
    status: "PLANNED",
  });

  await db.writeAudit(auditEntry(ctx, "assessment.period_created", "AssessmentPeriod", period.id, undefined, periodSnapshot(period)));

  return periodSnapshot(period);
}

/** Forward-only status transition with a before/after status audit entry. */
async function transitionPeriod(
  ctx: TenantContext,
  db: AssessmentDb,
  period: PeriodRow,
  to: "OPEN" | "CLOSED",
  action: string,
): Promise<Record<string, unknown>> {
  const beforeStatus = period.status; // snapshot: adapters may mutate the row
  await db.updatePeriodStatus(period.id, to);
  await db.writeAudit(auditEntry(ctx, action, "AssessmentPeriod", period.id, { status: beforeStatus }, { status: to }));
  return periodSnapshot({ ...period, status: to });
}

/** Open a planned period: PLANNED → OPEN (forward-only lifecycle). */
export async function openPeriod(
  ctx: TenantContext,
  db: AssessmentDb,
  periodId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "assessment.periods.manage");
  const period = await loadContextPeriod(ctx, db, periodId);
  if (period.status !== "PLANNED") {
    throw new ConflictError(
      period.status === "OPEN"
        ? "This assessment period is already open"
        : "This assessment period is closed and cannot be reopened",
    );
  }
  return transitionPeriod(ctx, db, period, "OPEN", "assessment.period_opened");
}

/** Close an open period: OPEN → CLOSED (forward-only lifecycle). */
export async function closePeriod(
  ctx: TenantContext,
  db: AssessmentDb,
  periodId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "assessment.periods.manage");
  const period = await loadContextPeriod(ctx, db, periodId);
  if (period.status !== "OPEN") {
    throw new ConflictError(
      period.status === "PLANNED"
        ? "This assessment period has not been opened yet"
        : "This assessment period is already closed",
    );
  }
  return transitionPeriod(ctx, db, period, "CLOSED", "assessment.period_closed");
}

// ── Mark recording ───────────────────────────────────────────────────────────

/**
 * Enter (or re-enter) a mark for one learner in one learning area of one
 * period. Requires an OPEN period and an ACTIVE enrolment of the learner in
 * the period's academic year. Upsert semantics: re-entering a mark for the
 * same learner + period + learning area updates the existing row.
 */
export async function enterMark(
  ctx: TenantContext,
  db: AssessmentDb,
  input: EnterMarkInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "assessment.records.record");

  const validation = validateEnterMarkInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const period = await loadContextPeriod(ctx, db, data.periodId);
  if (period.status !== "OPEN") {
    throw new ConflictError(
      period.status === "PLANNED"
        ? "This assessment period has not been opened yet - marks cannot be entered"
        : "This assessment period is closed - marks can no longer be entered",
    );
  }

  const area = await db.findLearningArea(ctx.tenantId, data.learningAreaId);
  if (!area) throw new NotFoundError("Learning area");

  const term = await db.findTerm(ctx.tenantId, period.termId);
  if (!term) throw new NotFoundError("Term");

  const enrolment = await db.findEnrolmentForLearnerInYear(ctx.tenantId, data.learnerId, term.academicYearId);
  if (!enrolment) {
    // Documented decision: a learner with no enrolment row for the period's
    // academic year is treated as a missing resource → 404 NOT_FOUND.
    throw new NotFoundError("Enrolment");
  }
  if (enrolment.status !== "ACTIVE") {
    throw new ConflictError("The learner's enrolment for this year is not active");
  }

  const existing = await db.findRecord(ctx.tenantId, data.learnerId, data.learningAreaId, period.id);
  // Snapshot the previous mark before the write: adapters may mutate/replace
  // the fetched row during the upsert.
  const beforeScore = existing?.score ?? null;
  const beforeRemarks = existing?.remarks ?? null;
  const payload: UpsertRecordData = {
    id: existing?.id,
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    learnerId: data.learnerId,
    learningAreaId: data.learningAreaId,
    assessmentPeriodId: period.id,
    score: data.score,
    // Grade computation (CBE rubric) is post-MVP - recorded as null.
    grade: existing?.grade ?? null,
    remarks: data.comment ?? null,
    // resolved from the acting user's staff record by the app adapter.
    recordedByStaffId: existing?.recordedByStaffId ?? null,
    recordedAt: new Date(),
  };
  const saved = await db.upsertRecord(payload);

  await db.writeAudit(
    auditEntry(
      ctx,
      existing ? "assessment.mark_updated" : "assessment.mark_recorded",
      "AssessmentRecord",
      saved.id,
      existing
        ? { learnerId: data.learnerId, learningAreaId: data.learningAreaId, assessmentPeriodId: period.id, score: beforeScore, remarks: beforeRemarks }
        : undefined,
      { learnerId: data.learnerId, learningAreaId: data.learningAreaId, assessmentPeriodId: period.id, score: saved.score ?? null, remarks: saved.remarks ?? null },
    ),
  );

  return recordSnapshot(saved);
}

// ── Queries ──────────────────────────────────────────────────────────────────

/**
 * The marks-entry grid for one class in one period: every recorded mark of
 * learners enrolled in the class group. List queries spread scopedTenantWhere.
 */
export async function listRecords(
  ctx: TenantContext,
  db: AssessmentDb,
  filter: ReportFilterInput,
): Promise<{ period: Record<string, unknown>; rows: Record<string, unknown>[]; total: number }> {
  requirePermission(ctx, "assessment.records.view");

  const validation = validateReportFilter(filter);
  if (!validation.ok) throw new ValidationError(validation.errors);
  if (!validation.value.classGroupId) {
    throw new ValidationError([{ field: "classGroupId", message: "Select the class whose marks grid you want to view" }]);
  }

  const period = await loadContextPeriod(ctx, db, validation.value.periodId);
  const rows = await db.listRecordsForClass({
    ...scopedTenantWhere(ctx),
    classGroupId: validation.value.classGroupId,
    periodId: period.id,
  });

  return { period: periodSnapshot(period), rows: rows.map(recordSnapshot), total: rows.length };
}

/**
 * One learner's assessment report for one period: all recorded areas with
 * scores, the total and the average. Ranking learners is OUT of MVP scope -
 * deliberately not computed here.
 */
export async function learnerReport(
  ctx: TenantContext,
  db: AssessmentDb,
  filter: ReportFilterInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "assessment.reports.view");

  const validation = validateReportFilter(filter);
  if (!validation.ok) throw new ValidationError(validation.errors);
  if (!validation.value.learnerId) {
    throw new ValidationError([{ field: "learnerId", message: "Select the learner whose report you want to view" }]);
  }

  const period = await loadContextPeriod(ctx, db, validation.value.periodId);
  const records = await db.listRecordsForLearner({
    ...scopedTenantWhere(ctx),
    learnerId: validation.value.learnerId,
    periodId: period.id,
  });

  const areas: Record<string, unknown>[] = [];
  let total = 0;
  let scoredCount = 0;
  for (const record of records) {
    const area = await db.findLearningArea(ctx.tenantId, record.learningAreaId);
    if (record.score !== null && record.score !== undefined) {
      total += record.score;
      scoredCount += 1;
    }
    areas.push({
      learningAreaId: record.learningAreaId,
      learningAreaCode: area?.code ?? null,
      learningAreaName: area?.name ?? null,
      score: record.score ?? null,
      grade: record.grade ?? null,
      remarks: record.remarks ?? null,
      recordedAt: record.recordedAt.toISOString(),
    });
  }

  return {
    learnerId: validation.value.learnerId,
    period: periodSnapshot(period),
    areas,
    recordedAreas: records.length,
    scoredAreas: scoredCount,
    totalScore: Math.round(total * 100) / 100,
    averageScore: scoredCount > 0 ? Math.round((total / scoredCount) * 100) / 100 : null,
    // "rank" is intentionally absent - learner ranking is out of MVP scope.
  };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeAssessmentService(ctxProvider: () => TenantContext, db: AssessmentDb) {
  return {
    createPeriod: (input: CreatePeriodInput) => createPeriod(ctxProvider(), db, input),
    openPeriod: (periodId: string) => openPeriod(ctxProvider(), db, periodId),
    closePeriod: (periodId: string) => closePeriod(ctxProvider(), db, periodId),
    enterMark: (input: EnterMarkInput) => enterMark(ctxProvider(), db, input),
    listRecords: (filter: ReportFilterInput) => listRecords(ctxProvider(), db, filter),
    learnerReport: (filter: ReportFilterInput) => learnerReport(ctxProvider(), db, filter),
  };
}
