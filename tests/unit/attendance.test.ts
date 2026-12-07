/**
 * SchoolManSys - attendance service unit tests with an in-memory AttendanceDb
 * (the mock doubles as the adapter contract documented in CONTRACT.md).
 * upsertRecord enforces the schema's @@unique([tenantId, sessionId, learnerId]).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/attendance.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  classAttendanceReport,
  completeSession,
  createSession,
  listSessions,
  startSession,
  takeRegister,
  updateRecord,
  type AttendanceDb,
  type RecordRow,
  type SessionRow,
} from "../../src/modules/attendance/service.ts";
import { validateCreateSessionInput, validateTakeRegisterInput } from "../../src/modules/attendance/validators.ts";

// ── In-memory AttendanceDb ───────────────────────────────────────────────────

interface Store {
  classGroups: Map<string, { id: string; academicYearId: string; name: string; tenantId: string }>;
  enrolments: Array<{ id: string; tenantId: string; learnerId: string; classGroupId: string; status: string }>;
  sessions: SessionRow[];
  records: RecordRow[];
  audit: Array<{ tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown }>;
}

const isoDate = (d: Date): string => d.toISOString().slice(0, 10);

function makeStore(): Store {
  return {
    classGroups: new Map([
      ["cls_1", { id: "cls_1", academicYearId: "ayr_2026", name: "Grade 4 - Blue", tenantId: "tnt_demo" }],
      ["cls_2", { id: "cls_2", academicYearId: "ayr_2026", name: "Grade 4 - Red", tenantId: "tnt_demo" }],
      ["cls_9", { id: "cls_9", academicYearId: "ayr_2026", name: "Grade 9 - Rival", tenantId: "tnt_rival" }],
    ]),
    enrolments: [
      { id: "enr_1", tenantId: "tnt_demo", learnerId: "lrn_1", classGroupId: "cls_1", status: "ACTIVE" },
      { id: "enr_2", tenantId: "tnt_demo", learnerId: "lrn_2", classGroupId: "cls_1", status: "ACTIVE" },
      { id: "enr_3", tenantId: "tnt_demo", learnerId: "lrn_3", classGroupId: "cls_1", status: "ACTIVE" },
      { id: "enr_4", tenantId: "tnt_demo", learnerId: "lrn_4", classGroupId: "cls_1", status: "ACTIVE" },
      { id: "enr_5", tenantId: "tnt_demo", learnerId: "lrn_5", classGroupId: "cls_2", status: "ACTIVE" },
      // Enrolled in cls_1 but the enrolment is no longer ACTIVE:
      { id: "enr_6", tenantId: "tnt_demo", learnerId: "lrn_6", classGroupId: "cls_1", status: "TRANSFERRED_OUT" },
      { id: "enr_9", tenantId: "tnt_rival", learnerId: "lrn_9", classGroupId: "cls_9", status: "ACTIVE" },
    ],
    sessions: [], records: [], audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): AttendanceDb {
  const nextId = (kind: string) => `${kind}_${String(++seq).padStart(3, "0")}`;
  return {
    async findClassGroup(tenantId, classGroupId) {
      const cg = store.classGroups.get(classGroupId);
      return cg && cg.tenantId === tenantId ? { id: cg.id, academicYearId: cg.academicYearId, name: cg.name } : null;
    },
    async findSessionById(id) {
      return store.sessions.find((s) => s.id === id) ?? null; // Prisma findUnique: no tenant filter
    },
    async findSessionByClassAndDate(tenantId, classGroupId, sessionDate) {
      return store.sessions.find((s) => s.tenantId === tenantId && s.classGroupId === classGroupId && isoDate(s.sessionDate) === isoDate(sessionDate)) ?? null;
    },
    async createSession(data) {
      // Mirror the schema's @@unique([tenantId, classGroupId, sessionDate]).
      const clash = store.sessions.find((s) => s.tenantId === data.tenantId && s.classGroupId === data.classGroupId && isoDate(s.sessionDate) === isoDate(data.sessionDate));
      if (clash) throw new Error("UNIQUE_VIOLATION: attendance_sessions.tenantId_classGroupId_sessionDate");
      const session = { ...data, id: nextId("ses"), createdAt: new Date() } as SessionRow;
      store.sessions.push(session);
      return session;
    },
    async updateSessionStatus(id, status, patch) {
      const session = store.sessions.find((s) => s.id === id);
      if (session) {
        session.status = status;
        if (patch?.takenAt) session.takenAt = patch.takenAt;
      }
    },
    async listEnrolledLearnerIds(tenantId, classGroupId) {
      // ACTIVE enrolments only (LearnerEnrolment.status = ACTIVE).
      return store.enrolments
        .filter((e) => e.tenantId === tenantId && e.classGroupId === classGroupId && e.status === "ACTIVE")
        .map((e) => e.learnerId);
    },
    async upsertRecord(data) {
      // Mirror the schema's @@unique([tenantId, sessionId, learnerId]).
      const existing = store.records.find((r) => r.tenantId === data.tenantId && r.sessionId === data.sessionId && r.learnerId === data.learnerId);
      if (existing) {
        existing.status = data.status;
        existing.reason = data.reason ?? null;
        existing.recordedAt = new Date();
        return existing;
      }
      const record = { ...data, id: nextId("rec"), reason: data.reason ?? null, recordedAt: new Date() } as RecordRow;
      store.records.push(record);
      return record;
    },
    async findRecordById(id) {
      return store.records.find((r) => r.id === id) ?? null; // Prisma findUnique: no tenant filter
    },
    async updateRecord(id, data) {
      const record = store.records.find((r) => r.id === id);
      if (record) {
        record.status = data.status;
        record.reason = data.reason ?? null;
        record.recordedAt = new Date();
      }
    },
    async listSessions(where) {
      const dateFrom = where.dateFrom ? isoDate(where.dateFrom) : null;
      const dateTo = where.dateTo ? isoDate(where.dateTo) : null;
      const matched = store.sessions
        .filter((s) => s.tenantId === where.tenantId)
        .filter((s) => !where.classGroupId || s.classGroupId === where.classGroupId)
        .filter((s) => !dateFrom || isoDate(s.sessionDate) >= dateFrom)
        .filter((s) => !dateTo || isoDate(s.sessionDate) <= dateTo);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async aggregateReport(where) {
      const dateFrom = where.dateFrom ? isoDate(where.dateFrom) : null;
      const dateTo = where.dateTo ? isoDate(where.dateTo) : null;
      const sessions = store.sessions
        .filter((s) => s.tenantId === where.tenantId && s.classGroupId === where.classGroupId)
        .filter((s) => !dateFrom || isoDate(s.sessionDate) >= dateFrom)
        .filter((s) => !dateTo || isoDate(s.sessionDate) <= dateTo);
      const sessionIds = new Set(sessions.map((s) => s.id));
      const counts = { sessionsCount: sessions.length, present: 0, absent: 0, late: 0, excused: 0 };
      for (const r of store.records) {
        if (r.tenantId === where.tenantId && sessionIds.has(r.sessionId)) {
          counts[r.status.toLowerCase() as "present" | "absent" | "late" | "excused"] += 1;
        }
      }
      return counts;
    },
    async writeAudit(entry) {
      store.audit.push(entry);
    },
  };
}

// ── Context + fixtures ───────────────────────────────────────────────────────

const ALL_ATTENDANCE = ["attendance.sessions.view", "attendance.sessions.take", "attendance.records.update", "attendance.reports.view"];

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_admin",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_1",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set(ALL_ATTENDANCE),
    ipAddress: "10.0.0.1",
    userAgent: "node-test-agent",
    ...overrides,
  };
}

function rivalContext(): TenantContext {
  return buildContext({
    userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival",
    roleCodes: ["HEADTEACHER"], permissions: new Set(ALL_ATTENDANCE),
  });
}

const defaultMarks = [
  { learnerId: "lrn_1", status: "PRESENT" as const },
  { learnerId: "lrn_2", status: "ABSENT" as const },
  { learnerId: "lrn_3", status: "LATE" as const, note: "Bus delay" },
  { learnerId: "lrn_4", status: "EXCUSED" as const, note: "School trip" },
];

/** createSession + startSession in one step; returns the session id. */
async function openSession(ctx: TenantContext, db: AttendanceDb, classGroupId: string, sessionDate: string): Promise<string> {
  const created = await createSession(ctx, db, { classGroupId, sessionDate });
  await startSession(ctx, db, { sessionId: String(created.id) });
  return String(created.id);
}

/** Fixed 3-session report fixture for cls_1 (dates 2026-06-01..03). */
const reportFixtureMarks: Array<[string, Array<{ learnerId: string; status: "PRESENT" | "ABSENT" | "LATE" | "EXCUSED" }>]> = [
  ["2026-06-01", [{ learnerId: "lrn_1", status: "PRESENT" }, { learnerId: "lrn_2", status: "ABSENT" }, { learnerId: "lrn_3", status: "LATE" }, { learnerId: "lrn_4", status: "EXCUSED" }]],
  ["2026-06-02", [{ learnerId: "lrn_1", status: "PRESENT" }, { learnerId: "lrn_2", status: "PRESENT" }, { learnerId: "lrn_3", status: "ABSENT" }, { learnerId: "lrn_4", status: "LATE" }]],
  ["2026-06-03", [{ learnerId: "lrn_1", status: "LATE" }, { learnerId: "lrn_2", status: "PRESENT" }, { learnerId: "lrn_3", status: "PRESENT" }, { learnerId: "lrn_4", status: "PRESENT" }]],
];

async function buildReportFixture(ctx: TenantContext, db: AttendanceDb): Promise<void> {
  for (const [date, marks] of reportFixtureMarks) {
    const sessionId = await openSession(ctx, db, "cls_1", date);
    await takeRegister(ctx, db, { sessionId, marks });
    await completeSession(ctx, db, { sessionId });
  }
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("createSession validator rejects malformed/future dates and an empty class", () => {
  const bad = validateCreateSessionInput({ classGroupId: "  ", sessionDate: "02/06/2026" });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "classGroupId"));
    assert.ok(bad.errors.some((e) => e.field === "sessionDate" && e.message.includes("YYYY-MM-DD")));
  }
  const impossible = validateCreateSessionInput({ classGroupId: "cls_1", sessionDate: "2026-02-30" });
  assert.equal(impossible.ok, false);
  const future = validateCreateSessionInput({ classGroupId: "cls_1", sessionDate: "2026-12-31" });
  assert.equal(future.ok, false);
  if (!future.ok) assert.ok(future.errors.some((e) => e.message.includes("future")));
  const good = validateCreateSessionInput({ classGroupId: "cls_1", sessionDate: "2026-06-01", note: "Short day" });
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.value.sessionDate.toISOString().slice(0, 10), "2026-06-01");
});

test("takeRegister validator rejects unknown status, blank learner ids, duplicates and empty marks", () => {
  const bad = validateTakeRegisterInput({
    sessionId: "",
    marks: [
      { learnerId: "lrn_1", status: "SICK" as never },
      { learnerId: "  ", status: "PRESENT" },
      { learnerId: "lrn_1", status: "PRESENT" }, // duplicate of marks[0]
    ],
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "sessionId"));
    assert.ok(bad.errors.some((e) => e.field === "marks[0].status"));
    assert.ok(bad.errors.some((e) => e.field === "marks[1].learnerId"));
    assert.ok(bad.errors.some((e) => e.field === "marks[2].learnerId" && e.message.includes("once")));
  }
  const empty = validateTakeRegisterInput({ sessionId: "ses_1", marks: [] });
  assert.equal(empty.ok, false);
});

// ── Service checks ───────────────────────────────────────────────────────────

test("happy path: create, start, take register and complete writes records and the audit trail", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const created = await createSession(ctx, db, { classGroupId: "cls_1", sessionDate: "2026-06-01" });
  assert.equal(created.status, "PENDING");
  const sessionId = String(created.id);

  await startSession(ctx, db, { sessionId });
  const result = await takeRegister(ctx, db, { sessionId, marks: defaultMarks });
  assert.equal(result.marksSubmitted, 4);
  assert.equal(store.records.length, 4);
  assert.equal(store.records.find((r) => r.learnerId === "lrn_3")?.status, "LATE");
  assert.equal(store.records.find((r) => r.learnerId === "lrn_3")?.reason, "Bus delay"); // note -> reason column
  assert.equal(store.records.find((r) => r.learnerId === "lrn_4")?.reason, "School trip");

  const completed = await completeSession(ctx, db, { sessionId });
  assert.equal(completed.status, "COMPLETED");
  assert.ok(completed.takenAt);

  assert.deepEqual(store.audit.map((a) => a.action), [
    "attendance.session_created", "attendance.session_started", "attendance.register_taken", "attendance.session_completed",
  ]);
  const registerAudit = store.audit.find((a) => a.action === "attendance.register_taken");
  assert.equal(registerAudit?.entityId, sessionId);
  assert.deepEqual((registerAudit?.afterData as { totals: Record<string, number> }).totals, { PRESENT: 1, ABSENT: 1, LATE: 1, EXCUSED: 1 });
  assert.equal(store.audit.every((a) => a.tenantId === "tnt_demo" && a.actorUserId === "usr_admin"), true);
});

test("re-taking an open register upserts marks instead of duplicating records", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const sessionId = await openSession(ctx, db, "cls_1", "2026-06-01");

  await takeRegister(ctx, db, { sessionId, marks: [{ learnerId: "lrn_1", status: "ABSENT" }] });
  await takeRegister(ctx, db, { sessionId, marks: [{ learnerId: "lrn_1", status: "PRESENT" }] });

  assert.equal(store.records.length, 1, "unique [tenantId, sessionId, learnerId] holds");
  assert.equal(store.records[0]?.status, "PRESENT");
  const registerAudits = store.audit.filter((a) => a.action === "attendance.register_taken");
  assert.equal(registerAudits.length, 2, "one register_taken audit per call");
});

test("a second session for the same class and date conflicts; other days/classes stay free", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  await createSession(ctx, db, { classGroupId: "cls_1", sessionDate: "2026-06-01" });

  await assert.rejects(
    () => createSession(ctx, db, { classGroupId: "cls_1", sessionDate: "2026-06-01" }),
    ConflictError,
  );
  assert.equal(store.sessions.length, 1);

  // Same class, next day is fine; same day, another class is fine.
  await createSession(ctx, db, { classGroupId: "cls_1", sessionDate: "2026-06-02" });
  await createSession(ctx, db, { classGroupId: "cls_2", sessionDate: "2026-06-01" });
  assert.equal(store.sessions.length, 3);
});

test("missing attendance.sessions.take permission is blocked before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set(["attendance.sessions.view"]) });

  await assert.rejects(() => createSession(ctx, db, { classGroupId: "cls_1", sessionDate: "2026-06-01" }), ForbiddenError);
  await assert.rejects(() => takeRegister(ctx, db, { sessionId: "ses_1", marks: defaultMarks }), ForbiddenError);
  await assert.rejects(() => completeSession(ctx, db, { sessionId: "ses_1" }), ForbiddenError);
  assert.equal(store.sessions.length, 0);
  assert.equal(store.records.length, 0);
  assert.equal(store.audit.length, 0);
});

test("cross-tenant session and record access is CROSS_TENANT_BLOCKED, missing ids are NOT_FOUND", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const sessionId = await openSession(buildContext(), db, "cls_1", "2026-06-01");
  const registered = await takeRegister(buildContext(), db, { sessionId, marks: defaultMarks });
  const recordId = String((registered.records as Array<{ id: string }>)[0]?.id);

  const rival = rivalContext();
  await assert.rejects(() => takeRegister(rival, db, { sessionId, marks: defaultMarks }), CrossTenantAccessError);
  await assert.rejects(() => startSession(rival, db, { sessionId }), CrossTenantAccessError);
  await assert.rejects(() => updateRecord(rival, db, { recordId, status: "PRESENT" }), CrossTenantAccessError);
  await assert.rejects(() => takeRegister(rival, db, { sessionId: "ses_missing", marks: defaultMarks }), NotFoundError);

  assert.equal(store.records.length, 4); // rival wrote nothing
  assert.equal(store.records.every((r) => r.tenantId === "tnt_demo"), true);
});

test("marks for learners without an ACTIVE enrolment in the class are rejected, nothing written", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const sessionId = await openSession(ctx, db, "cls_1", "2026-06-01");

  // lrn_5 belongs to cls_2; lrn_6 is enrolled in cls_1 but TRANSFERRED_OUT.
  await assert.rejects(
    () => takeRegister(ctx, db, { sessionId, marks: [{ learnerId: "lrn_5", status: "PRESENT" }] }),
    (err: unknown) => err instanceof ValidationError && err.fieldErrors?.[0]?.field === "marks[0].learnerId",
  );
  await assert.rejects(
    () => takeRegister(ctx, db, { sessionId, marks: [{ learnerId: "lrn_6", status: "PRESENT" }] }),
    ValidationError,
  );

  assert.equal(store.records.length, 0);
  assert.equal(store.audit.filter((a) => a.action === "attendance.register_taken").length, 0);
});

test("a COMPLETED register is frozen: no further marks accepted", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const sessionId = await openSession(ctx, db, "cls_1", "2026-06-01");
  await takeRegister(ctx, db, { sessionId, marks: defaultMarks });
  await completeSession(ctx, db, { sessionId });

  await assert.rejects(
    () => takeRegister(ctx, db, { sessionId, marks: [{ learnerId: "lrn_1", status: "LATE" }] }),
    ConflictError,
  );
  assert.equal(store.records.length, 4); // nothing changed
});

test("corrections on a submitted register require a reason and audit before/after", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const sessionId = await openSession(ctx, db, "cls_1", "2026-06-01");
  const result = await takeRegister(ctx, db, { sessionId, marks: defaultMarks });
  await completeSession(ctx, db, { sessionId });
  const records = result.records as Array<{ id: string; learnerId: string; status: string }>;
  const absentRecord = records.find((r) => r.learnerId === "lrn_2")!;
  const lateRecord = records.find((r) => r.learnerId === "lrn_3")!;

  // No reason on a COMPLETED session -> 422, record untouched.
  await assert.rejects(
    () => updateRecord(ctx, db, { recordId: absentRecord.id, status: "LATE" }),
    (err: unknown) => err instanceof ValidationError && err.fieldErrors?.[0]?.field === "reason",
  );
  assert.equal(store.records.find((r) => r.id === absentRecord.id)?.status, "ABSENT");

  // With a reason the correction lands and is audited with before/after.
  const corrected = await updateRecord(ctx, db, { recordId: absentRecord.id, status: "LATE", reason: "Arrived 09:20, bus delay" });
  assert.equal(corrected.status, "LATE");
  const audit = store.audit.filter((a) => a.action === "attendance.record_corrected");
  assert.equal(audit.length, 1);
  assert.equal((audit[0]?.beforeData as { status: string }).status, "ABSENT");
  assert.equal((audit[0]?.afterData as { status: string; reason: string }).status, "LATE");
  assert.equal((audit[0]?.afterData as { reason: string }).reason, "Arrived 09:20, bus delay");

  // `note` is accepted as an alias for reason on a COMPLETED session too.
  await updateRecord(ctx, db, { recordId: lateRecord.id, status: "PRESENT", note: "Marked LATE in error" });
  assert.equal(store.records.find((r) => r.id === lateRecord.id)?.reason, "Marked LATE in error");
  assert.equal(store.audit.filter((a) => a.action === "attendance.record_corrected").length, 2);
});

test("corrections need attendance.records.update and never touch another tenant's row", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const sessionId = await openSession(buildContext(), db, "cls_1", "2026-06-01");
  const result = await takeRegister(buildContext(), db, { sessionId, marks: defaultMarks });
  const recordId = String((result.records as Array<{ id: string }>)[0]?.id);

  const weak = buildContext({ permissions: new Set(["attendance.sessions.take", "attendance.sessions.view"]) });
  await assert.rejects(() => updateRecord(weak, db, { recordId, status: "PRESENT", reason: "x" }), ForbiddenError);
  assert.equal(store.records.find((r) => r.id === recordId)?.status, "PRESENT");
  assert.equal(store.audit.filter((a) => a.action === "attendance.record_corrected").length, 0);
});

test("classAttendanceReport computes counts and the EXCUSED-excluded rate on a fixed fixture", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  await buildReportFixture(ctx, db);

  // Totals over all three sessions: P=6, A=2, L=3, E=1 -> (6+3)/(6+2+3)=9/11.
  const full = await classAttendanceReport(ctx, db, { classGroupId: "cls_1" });
  assert.equal(full.sessionsCount, 3);
  assert.deepEqual(full.marks, { present: 6, absent: 2, late: 3, excused: 1 });
  assert.equal(full.attendanceRate, 0.8182, "9/11 rounded to 4dp; including EXCUSED would give 0.75");

  // Date-range subset (2026-06-02..03): P=5, A=1, L=2, E=0 -> 7/8 = 0.875.
  const subset = await classAttendanceReport(ctx, db, { classGroupId: "cls_1", dateFrom: "2026-06-02", dateTo: "2026-06-03" });
  assert.equal(subset.sessionsCount, 2);
  assert.deepEqual(subset.marks, { present: 5, absent: 1, late: 2, excused: 0 });
  assert.equal(subset.attendanceRate, 0.875);

  // Report permission gate and unknown class.
  await assert.rejects(
    () => classAttendanceReport(buildContext({ permissions: new Set(["attendance.sessions.take"]) }), db, { classGroupId: "cls_1" }),
    ForbiddenError,
  );
  await assert.rejects(() => classAttendanceReport(ctx, db, { classGroupId: "cls_404" }), NotFoundError);
});

test("listSessions is tenant-scoped and honours class/date filters and the view permission", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await createSession(buildContext(), db, { classGroupId: "cls_1", sessionDate: "2026-06-01" });
  await createSession(buildContext(), db, { classGroupId: "cls_2", sessionDate: "2026-06-02" });
  await createSession(rivalContext(), db, { classGroupId: "cls_9", sessionDate: "2026-06-01" });

  const demo = buildContext();
  const all = await listSessions(demo, db, {});
  assert.equal(all.total, 2);
  assert.equal(all.rows.every((r) => String(r.classGroupId).startsWith("cls_")), true);

  const byClass = await listSessions(demo, db, { classGroupId: "cls_1" });
  assert.equal(byClass.total, 1);
  assert.equal(byClass.rows[0]?.sessionDate, "2026-06-01");

  const byRange = await listSessions(demo, db, { dateFrom: "2026-06-02" });
  assert.equal(byRange.total, 1);
  assert.equal(byRange.rows[0]?.classGroupId, "cls_2");

  const rival = await listSessions(rivalContext(), db, {});
  assert.equal(rival.total, 1);
  assert.equal(rival.rows[0]?.classGroupId, "cls_9", "rival never sees demo rows");

  await assert.rejects(
    () => listSessions(buildContext({ permissions: new Set(["attendance.sessions.take"]) }), db, {}),
    ForbiddenError,
  );
});

test("session status transitions are enforced: PENDING -> IN_PROGRESS -> COMPLETED only", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const created = await createSession(ctx, db, { classGroupId: "cls_1", sessionDate: "2026-06-01" });
  const sessionId = String(created.id);

  await assert.rejects(() => completeSession(ctx, db, { sessionId }), ConflictError); // PENDING cannot complete
  await startSession(ctx, db, { sessionId });
  await assert.rejects(() => startSession(ctx, db, { sessionId }), ConflictError); // cannot start twice
  const completed = await completeSession(ctx, db, { sessionId });
  assert.equal(completed.status, "COMPLETED");
  assert.ok(completed.takenAt);
  await assert.rejects(() => completeSession(ctx, db, { sessionId }), ConflictError); // cannot complete twice
  assert.equal(store.sessions.find((s) => s.id === sessionId)?.status, "COMPLETED");
});
