/**
 * SchoolManSys - attendance service (Document 08, Document 22 §11.8).
 *
 * Daily register sessions per class, mark taking, corrections and the
 * per-class attendance report. Every function follows the tenancy contract:
 *   1. guard permission from the tenant context
 *   2. validate input (pure validators)
 *   3. scope every query to ctx.tenantId (list) or assert on read/write-by-id
 *   4. write an audit entry for state changes
 *
 * Database access goes through the AttendanceDb interface so the service is
 * unit-testable with an in-memory mock and, in the app, implemented with
 * PrismaClient. Row shapes mirror prisma/schema.prisma models 1:1
 * (AttendanceSession, AttendanceRecord).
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
  validateCreateSessionInput, validateReportFilterInput, validateSessionFilterInput,
  validateSessionIdInput, validateTakeRegisterInput, validateUpdateRecordInput,
  type AttendanceMarkStatus, type CreateSessionInput, type ReportFilterInput,
  type SessionFilterInput, type SessionStatus, type TakeRegisterInput, type UpdateRecordInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export type { AttendanceMarkStatus, SessionStatus };

/** prisma/schema.prisma → model AttendanceSession (attendance_sessions). */
export interface SessionRow {
  id: string;
  tenantId: string;
  schoolId: string;
  classGroupId: string;
  /** Stored as a @db.Date: UTC midnight of the Kenyan school day. */
  sessionDate: Date;
  status: SessionStatus;
  takenByStaffId?: string | null;
  takenAt?: Date | null;
  createdAt: Date;
}

/** prisma/schema.prisma → model AttendanceRecord (attendance_records). */
export interface RecordRow {
  id: string;
  tenantId: string;
  sessionId: string;
  learnerId: string;
  status: AttendanceMarkStatus;
  reason?: string | null;
  recordedAt: Date;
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

export interface AttendanceDb {
  findClassGroup(tenantId: string, classGroupId: string): Promise<{ id: string; academicYearId: string; name: string } | null>;
  findSessionById(id: string): Promise<SessionRow | null>;
  findSessionByClassAndDate(tenantId: string, classGroupId: string, sessionDate: Date): Promise<SessionRow | null>;
  createSession(data: Omit<SessionRow, "id" | "createdAt">): Promise<SessionRow>;
  updateSessionStatus(id: string, status: SessionStatus, patch?: { takenAt?: Date }): Promise<void>;
  /** Learner ids with an ACTIVE enrolment in the class (LearnerEnrolment). */
  listEnrolledLearnerIds(tenantId: string, classGroupId: string): Promise<string[]>;
  /** Insert or update on @@unique([tenantId, sessionId, learnerId]). */
  upsertRecord(data: { tenantId: string; sessionId: string; learnerId: string; status: AttendanceMarkStatus; reason?: string | null }): Promise<RecordRow>;
  findRecordById(id: string): Promise<RecordRow | null>;
  updateRecord(id: string, data: { status: AttendanceMarkStatus; reason?: string | null }): Promise<void>;
  listSessions(where: { tenantId: string; classGroupId?: string; dateFrom?: Date; dateTo?: Date; skip: number; take: number }): Promise<{ rows: SessionRow[]; total: number }>;
  /** Roll-call grid: records of one session (corrections mode + re-open view). */
  listRecordsForSession(tenantId: string, sessionId: string): Promise<RecordRow[]>;
  /** Per-status mark counts and session count for one class (Prisma groupBy). */
  aggregateReport(where: { tenantId: string; classGroupId: string; dateFrom?: Date; dateTo?: Date }): Promise<{ sessionsCount: number; present: number; absent: number; late: number; excused: number }>;
  writeAudit(entry: AuditEntry): Promise<void>;
}

// ── Public output helpers ────────────────────────────────────────────────────

function toSessionPublic(row: SessionRow): Record<string, unknown> {
  return {
    id: row.id,
    classGroupId: row.classGroupId,
    sessionDate: row.sessionDate.toISOString().slice(0, 10),
    status: row.status,
    takenByStaffId: row.takenByStaffId ?? null,
    takenAt: row.takenAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

function toRecordPublic(row: RecordRow): Record<string, unknown> {
  return {
    id: row.id,
    sessionId: row.sessionId,
    learnerId: row.learnerId,
    status: row.status,
    reason: row.reason ?? null,
    recordedAt: row.recordedAt.toISOString(),
  };
}

/** dateTo is an inclusive day bound: widen UTC midnight to end-of-day. */
function endOfDayUtc(d: Date): Date {
  return new Date(d.getTime() + 24 * 3600 * 1000 - 1);
}

function countByStatus(marks: Array<{ status: AttendanceMarkStatus }>): Record<AttendanceMarkStatus, number> {
  const counts: Record<AttendanceMarkStatus, number> = { PRESENT: 0, ABSENT: 0, LATE: 0, EXCUSED: 0 };
  for (const m of marks) counts[m.status] += 1;
  return counts;
}

// ── Service operations ───────────────────────────────────────────────────────

/**
 * Create the daily register session for a class. Creating a session is part
 * of taking the register, so it sits behind attendance.sessions.take.
 * One session per classGroup+date (schema @@unique([tenantId, classGroupId,
 * sessionDate])) - a second same-day session is a ConflictError.
 * `note` is accepted for API compatibility but the MVP schema has no session
 * note column; it is preserved in the audit payload instead.
 */
export async function createSession(
  ctx: TenantContext,
  db: AttendanceDb,
  input: CreateSessionInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "attendance.sessions.take");

  const validation = validateCreateSessionInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const classGroup = await db.findClassGroup(ctx.tenantId, data.classGroupId);
  if (!classGroup) throw new NotFoundError("Class");

  const clash = await db.findSessionByClassAndDate(ctx.tenantId, data.classGroupId, data.sessionDate);
  if (clash) {
    throw new ConflictError(
      `A register for this class already exists on ${data.sessionDate.toISOString().slice(0, 10)}`,
    );
  }

  const session = await db.createSession({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    classGroupId: data.classGroupId,
    sessionDate: data.sessionDate,
    status: "PENDING",
    takenByStaffId: null,
    takenAt: null,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "attendance.session_created",
    entityType: "AttendanceSession",
    entityId: session.id,
    afterData: { classGroupId: session.classGroupId, sessionDate: toSessionPublic(session).sessionDate, status: "PENDING", note: data.note ?? null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return toSessionPublic(session);
}

/** Open a PENDING session: PENDING → IN_PROGRESS. */
export async function startSession(
  ctx: TenantContext,
  db: AttendanceDb,
  raw: { sessionId: string },
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "attendance.sessions.take");

  const validation = validateSessionIdInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);

  const session = await db.findSessionById(validation.value.sessionId);
  if (!session) throw new NotFoundError("Attendance session");
  assertSameTenant(ctx, session.tenantId);

  if (session.status !== "PENDING") {
    throw new ConflictError(`Only a pending session can be started (current status: ${session.status})`);
  }

  await db.updateSessionStatus(session.id, "IN_PROGRESS");

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "attendance.session_started",
    entityType: "AttendanceSession",
    entityId: session.id,
    beforeData: { status: "PENDING" }, afterData: { status: "IN_PROGRESS" },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { ...toSessionPublic(session), status: "IN_PROGRESS" };
}

/** Submit the register: IN_PROGRESS → COMPLETED, stamping takenAt. */
export async function completeSession(
  ctx: TenantContext,
  db: AttendanceDb,
  raw: { sessionId: string },
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "attendance.sessions.take");

  const validation = validateSessionIdInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);

  const session = await db.findSessionById(validation.value.sessionId);
  if (!session) throw new NotFoundError("Attendance session");
  assertSameTenant(ctx, session.tenantId);

  if (session.status !== "IN_PROGRESS") {
    throw new ConflictError(session.status === "PENDING" ? "Start the session before completing it" : "This session is already completed");
  }

  const takenAt = new Date();
  await db.updateSessionStatus(session.id, "COMPLETED", { takenAt });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "attendance.session_completed",
    entityType: "AttendanceSession",
    entityId: session.id,
    beforeData: { status: "IN_PROGRESS" }, afterData: { status: "COMPLETED", takenAt: takenAt.toISOString() },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { ...toSessionPublic(session), status: "COMPLETED", takenAt: takenAt.toISOString() };
}

/**
 * Take the register: bulk upsert of one mark per enrolled learner.
 * Only learners with an ACTIVE enrolment in the session's class may be
 * marked; a session already COMPLETED is frozen. One audit entry
 * (attendance.register_taken) per call, never per mark.
 */
export async function takeRegister(
  ctx: TenantContext,
  db: AttendanceDb,
  input: TakeRegisterInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "attendance.sessions.take");

  const validation = validateTakeRegisterInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const session = await db.findSessionById(data.sessionId);
  if (!session) throw new NotFoundError("Attendance session");
  assertSameTenant(ctx, session.tenantId);

  if (session.status === "COMPLETED") {
    throw new ConflictError("This register has been completed and can no longer be marked");
  }

  const enrolled = new Set(await db.listEnrolledLearnerIds(ctx.tenantId, session.classGroupId));
  const firstUnknown = data.marks.findIndex((m) => !enrolled.has(m.learnerId));
  if (firstUnknown >= 0) {
    throw new ValidationError([{ field: `marks[${firstUnknown}].learnerId`, message: "Learner is not actively enrolled in this class" }]);
  }

  const written: RecordRow[] = [];
  for (const mark of data.marks) {
    written.push(await db.upsertRecord({
      tenantId: ctx.tenantId,
      sessionId: session.id,
      learnerId: mark.learnerId,
      status: mark.status,
      reason: mark.note ?? null, // API "note" persists in the record's reason column
    }));
  }

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "attendance.register_taken",
    entityType: "AttendanceSession",
    entityId: session.id,
    afterData: { classGroupId: session.classGroupId, sessionDate: toSessionPublic(session).sessionDate, totals: countByStatus(data.marks), marksSubmitted: data.marks.length },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { sessionId: session.id, status: session.status, marksSubmitted: written.length, records: written.map(toRecordPublic) };
}

/**
 * Correct one record after the fact (attendance.records.update). The
 * session's tenant is asserted too, as defence in depth. Correcting a record
 * in a COMPLETED (submitted) session requires a non-empty reason, which the
 * audit trail stores with the before/after payloads.
 */
export async function updateRecord(
  ctx: TenantContext,
  db: AttendanceDb,
  input: UpdateRecordInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "attendance.records.update");

  const validation = validateUpdateRecordInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const record = await db.findRecordById(data.recordId);
  if (!record) throw new NotFoundError("Attendance record");
  assertSameTenant(ctx, record.tenantId);

  const session = await db.findSessionById(record.sessionId);
  if (!session) throw new NotFoundError("Attendance session");
  assertSameTenant(ctx, session.tenantId);

  // API accepts note and/or reason; both land in the record's reason column.
  const reason = data.reason ?? data.note ?? null;
  if (session.status === "COMPLETED" && !reason) {
    throw new ValidationError([
      { field: "reason", message: "A reason is required when correcting a submitted register" },
    ]);
  }

  // Snapshot the before-state BEFORE the write: the adapter may mutate the
  // fetched row in place, and the audit must reflect the prior register.
  const before = { sessionId: record.sessionId, learnerId: record.learnerId, status: record.status, reason: record.reason ?? null };
  await db.updateRecord(record.id, { status: data.status, reason });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "attendance.record_corrected",
    entityType: "AttendanceRecord",
    entityId: record.id,
    beforeData: before,
    afterData: { sessionId: record.sessionId, learnerId: record.learnerId, status: data.status, reason, sessionStatus: session.status },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { id: record.id, sessionId: record.sessionId, learnerId: record.learnerId, status: data.status, reason };
}

/** Tenant-scoped session listing with class/date filters and paging. */
export async function listSessions(
  ctx: TenantContext,
  db: AttendanceDb,
  filter: SessionFilterInput & { page?: number; pageSize?: number },
): Promise<{ rows: Record<string, unknown>[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "attendance.sessions.view");

  const validation = validateSessionFilterInput(filter);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const result = await db.listSessions({
    ...scopedTenantWhere(ctx), // every list query is tenant-scoped
    classGroupId: data.classGroupId,
    dateFrom: data.dateFrom,
    dateTo: data.dateTo ? endOfDayUtc(data.dateTo) : undefined,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows.map(toSessionPublic), total: result.total, page, pageSize };
}

/**
 * Per-class attendance report over an inclusive date range.
 *
 * Attendance rate rule: rate = (PRESENT + LATE) / (PRESENT + ABSENT + LATE).
 * EXCUSED is excluded from the denominator — an excused non-attendance is an
 * approved absence (sick bay, school trip) and must not penalise the class
 * rate. A register with no markable records (denominator 0) yields rate 0.
 */
export async function classAttendanceReport(
  ctx: TenantContext,
  db: AttendanceDb,
  input: ReportFilterInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "attendance.reports.view");

  const validation = validateReportFilterInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const classGroup = await db.findClassGroup(ctx.tenantId, data.classGroupId);
  if (!classGroup) throw new NotFoundError("Class");

  const agg = await db.aggregateReport({
    ...scopedTenantWhere(ctx),
    classGroupId: data.classGroupId,
    dateFrom: data.dateFrom,
    dateTo: data.dateTo ? endOfDayUtc(data.dateTo) : undefined,
  });

  const markable = agg.present + agg.absent + agg.late; // EXCUSED excluded
  const rate = markable === 0 ? 0 : (agg.present + agg.late) / markable;

  return {
    classGroupId: data.classGroupId,
    className: classGroup.name,
    dateFrom: data.dateFrom?.toISOString().slice(0, 10) ?? null,
    dateTo: data.dateTo?.toISOString().slice(0, 10) ?? null,
    sessionsCount: agg.sessionsCount,
    marks: { present: agg.present, absent: agg.absent, late: agg.late, excused: agg.excused },
    markedCount: agg.present + agg.absent + agg.late + agg.excused,
    attendanceRate: Math.round(rate * 10000) / 10000,
  };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeAttendanceService(ctxProvider: () => TenantContext, db: AttendanceDb) {
  return {
    createSession: (input: CreateSessionInput) => createSession(ctxProvider(), db, input),
    startSession: (sessionId: string) => startSession(ctxProvider(), db, { sessionId }),
    completeSession: (sessionId: string) => completeSession(ctxProvider(), db, { sessionId }),
    takeRegister: (input: TakeRegisterInput) => takeRegister(ctxProvider(), db, input),
    updateRecord: (input: UpdateRecordInput) => updateRecord(ctxProvider(), db, input),
    listSessions: (filter: Parameters<typeof listSessions>[2]) => listSessions(ctxProvider(), db, filter),
    classAttendanceReport: (input: ReportFilterInput) => classAttendanceReport(ctxProvider(), db, input),
  };
}
