/**
 * SchoolManSys - assessment service unit tests with an in-memory AssessmentDb
 * (the mock doubles as the adapter contract documented in CONTRACT.md).
 *
 * Fixture: term trm_1 (tnt_demo, academic year ayr_2026, 2026-01-05..2026-04-03)
 * with learners lrn_1 / lrn_2 enrolled in cls_1, learning areas are_1..are_3;
 * a rival tenant tnt_rival owns term trm_9 / learner lrn_9 / area are_9.
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/assessment.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  closePeriod,
  createPeriod,
  enterMark,
  learnerReport,
  listRecords,
  openPeriod,
  type AssessmentDb,
} from "../../src/modules/assessment/service.ts";
import {
  validateCreatePeriodInput,
  validateEnterMarkInput,
} from "../../src/modules/assessment/validators.ts";

// ── In-memory AssessmentDb ───────────────────────────────────────────────────

interface Store {
  terms: Map<string, { id: string; tenantId: string; schoolId: string; academicYearId: string; startDate: Date; endDate: Date; status: "PLANNED" | "ACTIVE" | "CLOSED" }>;
  learningAreas: Map<string, { id: string; tenantId: string; schoolId: string; code: string; name: string; isCore: boolean; isActive: boolean }>;
  enrolments: Array<{ id: string; tenantId: string; schoolId: string; learnerId: string; classGroupId: string; academicYearId: string; status: string; enrolmentDate: Date }>;
  periods: Array<{ id: string; tenantId: string; schoolId: string; termId: string; name: string; startDate: Date; endDate: Date; status: string }>;
  records: Array<{ id: string; tenantId: string; schoolId: string; learnerId: string; learningAreaId: string; assessmentPeriodId: string; score: number | null; grade: string | null; remarks: string | null; recordedByStaffId: string | null; recordedAt: Date }>;
  audit: Array<{ tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown }>;
}

function makeStore(): Store {
  return {
    terms: new Map([
      ["trm_1", { id: "trm_1", tenantId: "tnt_demo", schoolId: "sch_demo", academicYearId: "ayr_2026", startDate: new Date("2026-01-05T00:00:00Z"), endDate: new Date("2026-04-03T00:00:00Z"), status: "ACTIVE" }],
      ["trm_9", { id: "trm_9", tenantId: "tnt_rival", schoolId: "sch_rival", academicYearId: "ayr_2027", startDate: new Date("2027-01-06T00:00:00Z"), endDate: new Date("2027-04-02T00:00:00Z"), status: "ACTIVE" }],
    ]),
    learningAreas: new Map([
      ["are_1", { id: "are_1", tenantId: "tnt_demo", schoolId: "sch_demo", code: "ENG", name: "English", isCore: true, isActive: true }],
      ["are_2", { id: "are_2", tenantId: "tnt_demo", schoolId: "sch_demo", code: "MAT", name: "Mathematics", isCore: true, isActive: true }],
      ["are_3", { id: "are_3", tenantId: "tnt_demo", schoolId: "sch_demo", code: "SCI", name: "Integrated Science", isCore: true, isActive: true }],
      ["are_9", { id: "are_9", tenantId: "tnt_rival", schoolId: "sch_rival", code: "KIS", name: "Kiswahili", isCore: true, isActive: true }],
    ]),
    enrolments: [
      { id: "enr_1", tenantId: "tnt_demo", schoolId: "sch_demo", learnerId: "lrn_1", classGroupId: "cls_1", academicYearId: "ayr_2026", status: "ACTIVE", enrolmentDate: new Date("2026-01-05T00:00:00Z") },
      { id: "enr_2", tenantId: "tnt_demo", schoolId: "sch_demo", learnerId: "lrn_2", classGroupId: "cls_1", academicYearId: "ayr_2026", status: "ACTIVE", enrolmentDate: new Date("2026-01-05T00:00:00Z") },
      { id: "enr_9", tenantId: "tnt_rival", schoolId: "sch_rival", learnerId: "lrn_9", classGroupId: "cls_9", academicYearId: "ayr_2027", status: "ACTIVE", enrolmentDate: new Date("2027-01-06T00:00:00Z") },
    ],
    periods: [], records: [], audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): AssessmentDb {
  const nextId = () => `id_${String(++seq).padStart(4, "0")}`;
  return {
    async findTerm(tenantId, termId) {
      const term = store.terms.get(termId);
      return term && term.tenantId === tenantId ? term : null;
    },
    async findPeriodById(periodId) {
      return store.periods.find((p) => p.id === periodId) ?? null;
    },
    async findPeriodByTermAndName(tenantId, termId, name) {
      return store.periods.find((p) => p.tenantId === tenantId && p.termId === termId && p.name === name) ?? null;
    },
    async createPeriod(data) {
      const period = { ...data, id: nextId() } as (typeof store.periods)[number];
      store.periods.push(period);
      return period;
    },
    async updatePeriodStatus(id, status) {
      const period = store.periods.find((p) => p.id === id);
      if (period) period.status = status;
    },
    async findEnrolmentForLearnerInYear(tenantId, learnerId, academicYearId) {
      const e = store.enrolments.find((x) => x.tenantId === tenantId && x.learnerId === learnerId && x.academicYearId === academicYearId);
      return e ?? null;
    },
    async findLearningArea(tenantId, learningAreaId) {
      const area = store.learningAreas.get(learningAreaId);
      return area && area.tenantId === tenantId ? area : null;
    },
    async findRecord(tenantId, learnerId, learningAreaId, assessmentPeriodId) {
      return store.records.find((r) => r.tenantId === tenantId && r.learnerId === learnerId && r.learningAreaId === learningAreaId && r.assessmentPeriodId === assessmentPeriodId) ?? null;
    },
    async upsertRecord(data) {
      if (data.id) {
        const row = store.records.find((r) => r.id === data.id);
        if (!row) throw new Error("RECORD_NOT_FOUND");
        Object.assign(row, data);
        return row;
      }
      // Mirror the schema's @@unique([tenantId, learnerId, learningAreaId, assessmentPeriodId]).
      const clash = store.records.some((r) => r.tenantId === data.tenantId && r.learnerId === data.learnerId
        && r.learningAreaId === data.learningAreaId && r.assessmentPeriodId === data.assessmentPeriodId);
      if (clash) {
        throw new Error("UNIQUE_VIOLATION: assessment_records.tenantId_learnerId_learningAreaId_assessmentPeriodId");
      }
      const row = { ...data, id: nextId() } as (typeof store.records)[number];
      store.records.push(row);
      return row;
    },
    async listRecordsForClass(where) {
      const roster = new Set(
        store.enrolments.filter((e) => e.tenantId === where.tenantId && e.classGroupId === where.classGroupId).map((e) => e.learnerId),
      );
      return store.records
        .filter((r) => r.tenantId === where.tenantId && r.assessmentPeriodId === where.periodId && roster.has(r.learnerId));
    },
    async listRecordsForLearner(where) {
      return store.records
        .filter((r) => r.tenantId === where.tenantId && r.learnerId === where.learnerId && r.assessmentPeriodId === where.periodId);
    },
    async writeAudit(entry) {
      store.audit.push(entry);
    },
  };
}

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_admin",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_1",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set([
      "assessment.periods.manage", "assessment.records.view",
      "assessment.records.record", "assessment.reports.view",
    ]),
    ipAddress: "10.0.0.1",
    userAgent: "node-test-agent",
    ...overrides,
  };
}

const basePeriod = {
  termId: "trm_1",
  name: "Mid Term",
  startDate: "2026-02-10",
  endDate: "2026-02-14",
};

const baseMark = {
  learnerId: "lrn_1",
  learningAreaId: "are_1",
  periodId: "per_1",
  score: 80,
  comment: "Good progress",
};

/** Create + open a period (defaults to the demo term) and return its id. */
async function makeOpenPeriod(ctx: TenantContext, db: AssessmentDb, overrides: Record<string, unknown> = {}): Promise<string> {
  const period = await createPeriod(ctx, db, { ...basePeriod, ...overrides } as typeof basePeriod);
  await openPeriod(ctx, db, String(period.id));
  return String(period.id);
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("createPeriod validator accepts good dates and rejects reversed/equal/missing ones", () => {
  const good = validateCreatePeriodInput(basePeriod);
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.name, "Mid Term");
    assert.ok(good.value.startDate instanceof Date);
    assert.equal(good.value.startDate.getUTCFullYear(), 2026);
  }

  for (const badEnd of ["2026-02-09", "2026-02-10"]) {
    const bad = validateCreatePeriodInput({ ...basePeriod, endDate: badEnd });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.ok(bad.errors.some((e) => e.field === "endDate"), `endDate error for ${badEnd}`);
  }

  const noTerm = validateCreatePeriodInput({ ...basePeriod, termId: "" });
  assert.equal(noTerm.ok, false);
  if (!noTerm.ok) assert.ok(noTerm.errors.some((e) => e.field === "termId"));

  const badFormat = validateCreatePeriodInput({ ...basePeriod, startDate: "10/02/2026" });
  assert.equal(badFormat.ok, false);
  if (!badFormat.ok) assert.ok(badFormat.errors.some((e) => e.field === "startDate"));
});

test("enterMark validator rejects out-of-range and 3-decimal scores and over-long comments", () => {
  assert.equal(validateEnterMarkInput({ ...baseMark, score: 101 }).ok, false);
  assert.equal(validateEnterMarkInput({ ...baseMark, score: -0.5 }).ok, false);
  const decimals = validateEnterMarkInput({ ...baseMark, score: 12.345 });
  assert.equal(decimals.ok, false);
  if (!decimals.ok) assert.ok(decimals.errors.some((e) => e.field === "score" && /decimal/i.test(e.message)));
  assert.equal(validateEnterMarkInput({ ...baseMark, score: "80" as never }).ok, false);

  const twoDecimals = validateEnterMarkInput({ ...baseMark, score: 78.55, comment: "  neat  " });
  assert.equal(twoDecimals.ok, true);
  if (twoDecimals.ok) assert.equal(twoDecimals.value.comment, "neat");

  const longComment = validateEnterMarkInput({ ...baseMark, comment: "x".repeat(301) });
  assert.equal(longComment.ok, false);
  if (!longComment.ok) assert.ok(longComment.errors.some((e) => e.field === "comment"));
  assert.equal(validateEnterMarkInput({ ...baseMark, comment: "x".repeat(300) }).ok, true);
});

// ── Period lifecycle ─────────────────────────────────────────────────────────

test("createPeriod creates a PLANNED period in the tenant and audits period_created", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const result = await createPeriod(ctx, db, basePeriod);

  assert.equal(result.status, "PLANNED");
  assert.equal(result.name, "Mid Term");
  assert.equal(result.startDate, "2026-02-10T00:00:00.000Z");
  assert.equal(store.periods.length, 1);
  assert.equal(store.periods[0]?.tenantId, "tnt_demo");
  assert.equal(store.periods[0]?.schoolId, "sch_demo");
  assert.equal(store.audit.length, 1);
  assert.equal(store.audit[0]?.action, "assessment.period_created");
  assert.equal(store.audit[0]?.entityType, "AssessmentPeriod");
  assert.equal(store.audit[0]?.entityId, result.id);
  assert.equal(store.audit[0]?.actorUserId, "usr_admin");
});

test("createPeriod conflicts on duplicate name per term and on dates outside the term", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  await createPeriod(ctx, db, basePeriod);

  // Same name within the same term → @@unique([tenantId, schoolId, termId, name]).
  await assert.rejects(() => createPeriod(ctx, db, basePeriod), ConflictError);
  // Well-formed but outside the term's date range (term: 2026-01-05..2026-04-03).
  await assert.rejects(
    () => createPeriod(ctx, db, { ...basePeriod, name: "Opener", startDate: "2026-01-02", endDate: "2026-01-20" }),
    ConflictError,
  );
  await assert.rejects(
    () => createPeriod(ctx, db, { ...basePeriod, name: "End Term", startDate: "2026-03-20", endDate: "2026-04-10" }),
    ConflictError,
  );
  assert.equal(store.periods.length, 1); // nothing persisted for the clashes
});

test("period lifecycle is forward-only: open then close, with before/after audits", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const periodId = await makeOpenPeriod(ctx, db, { name: "End Term", startDate: "2026-03-20", endDate: "2026-03-27" });

  const closed = await closePeriod(ctx, db, periodId);
  assert.equal(closed.status, "CLOSED");
  assert.equal(store.periods.find((p) => p.id === periodId)?.status, "CLOSED");

  const openedAudit = store.audit.find((a) => a.action === "assessment.period_opened");
  const closedAudit = store.audit.find((a) => a.action === "assessment.period_closed");
  assert.equal((openedAudit?.beforeData as { status: string }).status, "PLANNED");
  assert.equal((openedAudit?.afterData as { status: string }).status, "OPEN");
  assert.equal((closedAudit?.beforeData as { status: string }).status, "OPEN");
  assert.equal((closedAudit?.afterData as { status: string }).status, "CLOSED");

  // Forward only: a CLOSED period can never reopen...
  await assert.rejects(() => openPeriod(ctx, db, periodId), ConflictError);
  // ...and a PLANNED period cannot be closed straight away.
  const planned = await createPeriod(ctx, db, { ...basePeriod, name: "Opener", startDate: "2026-02-02", endDate: "2026-02-06" });
  await assert.rejects(() => closePeriod(ctx, db, String(planned.id)), ConflictError);
});

// ── Tenancy & permissions ────────────────────────────────────────────────────

test("missing permission blocks period and mark operations before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const admin = buildContext();
  const periodId = await makeOpenPeriod(admin, db);
  const auditor = buildContext({ permissions: new Set(["assessment.records.view"]) });

  await assert.rejects(() => createPeriod(auditor, db, basePeriod), ForbiddenError);
  await assert.rejects(() => openPeriod(auditor, db, periodId), ForbiddenError);
  await assert.rejects(() => enterMark(auditor, db, { ...baseMark, periodId }), ForbiddenError);
  await assert.rejects(
    () => learnerReport(buildContext({ permissions: new Set(["assessment.records.view"]) }), db, { learnerId: "lrn_1", periodId }),
    ForbiddenError,
  );

  assert.equal(store.records.length, 0);
  assert.ok(!store.audit.some((a) => a.action.startsWith("assessment.mark_")));
  assert.equal(store.periods.length, 1); // only the admin's period exists
});

test("cross-tenant period ids are blocked with CROSS_TENANT_BLOCKED everywhere", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const demo = buildContext();
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });
  const demoPeriodId = await makeOpenPeriod(demo, db);

  await assert.rejects(() => openPeriod(rival, db, demoPeriodId), CrossTenantAccessError);
  await assert.rejects(() => closePeriod(rival, db, demoPeriodId), CrossTenantAccessError);
  await assert.rejects(() => enterMark(rival, db, { ...baseMark, periodId: demoPeriodId }), CrossTenantAccessError);
  await assert.rejects(
    () => listRecords(rival, db, { classGroupId: "cls_9", periodId: demoPeriodId }),
    CrossTenantAccessError,
  );
  await assert.rejects(
    () => learnerReport(rival, db, { learnerId: "lrn_1", periodId: demoPeriodId }),
    CrossTenantAccessError,
  );

  assert.equal(store.periods.find((p) => p.id === demoPeriodId)?.status, "OPEN"); // untouched
  assert.equal(store.records.length, 0);
});

// ── Mark recording ───────────────────────────────────────────────────────────

test("enterMark records a mark on an open period and audits mark_recorded", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const periodId = await makeOpenPeriod(ctx, db);

  const result = await enterMark(ctx, db, { ...baseMark, periodId });

  assert.equal(result.score, 80);
  assert.equal(result.remarks, "Good progress");
  assert.equal(result.grade, null);
  assert.equal(store.records.length, 1);
  assert.equal(store.records[0]?.learnerId, "lrn_1");
  assert.equal(store.records[0]?.assessmentPeriodId, periodId);
  assert.ok(store.records[0]?.recordedAt instanceof Date);

  const audit = store.audit.find((a) => a.action === "assessment.mark_recorded");
  assert.ok(audit);
  assert.equal(audit.entityType, "AssessmentRecord");
  assert.equal(audit.entityId, result.id);
  assert.equal((audit.afterData as { score: number }).score, 80);
  assert.equal(audit.beforeData, undefined);
});

test("enterMark on a PLANNED or CLOSED period conflicts and persists nothing", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const planned = await createPeriod(ctx, db, basePeriod);
  await assert.rejects(() => enterMark(ctx, db, { ...baseMark, periodId: String(planned.id) }), ConflictError);

  const periodId = await makeOpenPeriod(ctx, db, { name: "End Term", startDate: "2026-03-20", endDate: "2026-03-27" });
  await closePeriod(ctx, db, periodId);
  await assert.rejects(() => enterMark(ctx, db, { ...baseMark, periodId }), ConflictError);

  assert.equal(store.records.length, 0);
  assert.ok(!store.audit.some((a) => a.action.startsWith("assessment.mark_")));
});

test("enterMark for a learner not enrolled in the period's year is NOT_FOUND (documented decision)", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const periodId = await makeOpenPeriod(ctx, db); // term trm_1 → academic year ayr_2026

  // lrn_9 is enrolled only in ayr_2027 under the rival tenant.
  const err = await enterMark(ctx, db, { ...baseMark, learnerId: "lrn_9", periodId }).then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof NotFoundError);
  assert.match(err.message, /Enrolment/);
  assert.equal(store.records.length, 0);
  assert.ok(!store.audit.some((a) => a.action.startsWith("assessment.mark_")));
});

test("score out of range surfaces 422 fieldErrors via the service and persists nothing", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const periodId = await makeOpenPeriod(ctx, db);

  try {
    await enterMark(ctx, db, { ...baseMark, periodId, score: 101 });
    assert.fail("expected ValidationError");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.equal(e.fieldErrors?.[0]?.field, "score");
  }
  await assert.rejects(() => enterMark(ctx, db, { ...baseMark, periodId, score: -1 }), ValidationError);

  assert.equal(store.records.length, 0);
  assert.ok(!store.audit.some((a) => a.action.startsWith("assessment.mark_")));
});

test("re-entering a mark updates the row, audits before/after and the unique constraint holds", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const periodId = await makeOpenPeriod(ctx, db);

  await enterMark(ctx, db, { ...baseMark, periodId, score: 80, comment: "first draft" });
  const updated = await enterMark(ctx, db, { ...baseMark, periodId, score: 95, comment: "revised after moderation" });

  assert.equal(store.records.length, 1); // upsert, not a second row
  assert.equal(store.records[0]?.score, 95);
  assert.equal(updated.remarks, "revised after moderation");

  const audit = store.audit.find((a) => a.action === "assessment.mark_updated");
  assert.ok(audit);
  const before = audit.beforeData as { score: number; remarks: string };
  const after = audit.afterData as { score: number; remarks: string };
  assert.equal(before.score, 80);
  assert.equal(before.remarks, "first draft");
  assert.equal(after.score, 95);
  assert.equal(after.remarks, "revised after moderation");

  // The mock adapter enforces the schema's @@unique as the final backstop.
  await assert.rejects(
    () => db.upsertRecord({
      tenantId: "tnt_demo", schoolId: "sch_demo", learnerId: "lrn_1", learningAreaId: "are_1",
      assessmentPeriodId: periodId, score: 70, grade: null, remarks: null,
      recordedByStaffId: null, recordedAt: new Date(),
    }),
    /UNIQUE_VIOLATION/,
  );
});

// ── Queries ──────────────────────────────────────────────────────────────────

test("listRecords is tenant-scoped, joins through enrolments and demands a class filter", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const demo = buildContext();
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });
  const demoPeriodId = await makeOpenPeriod(demo, db);
  const rivalPeriodId = await makeOpenPeriod(rival, db, { termId: "trm_9", name: "Rival Mid Term", startDate: "2027-02-10", endDate: "2027-02-14" });

  await enterMark(demo, db, { ...baseMark, periodId: demoPeriodId, score: 80 });
  await enterMark(demo, db, { ...baseMark, periodId: demoPeriodId, learnerId: "lrn_2", learningAreaId: "are_2", score: 65.5 });
  await enterMark(demo, db, { ...baseMark, periodId: demoPeriodId, learningAreaId: "are_2", score: 70 });
  await enterMark(rival, db, { learnerId: "lrn_9", learningAreaId: "are_9", periodId: rivalPeriodId, score: 90 });

  const mine = await listRecords(demo, db, { classGroupId: "cls_1", periodId: demoPeriodId });
  assert.equal(mine.total, 3);
  assert.equal((mine.period as { name: string }).name, "Mid Term");
  const learners = new Set(mine.rows.map((r) => r.learnerId));
  assert.deepEqual([...learners].sort(), ["lrn_1", "lrn_2"]); // roster join, no lrn_9

  const rivalList = await listRecords(rival, db, { classGroupId: "cls_9", periodId: rivalPeriodId });
  assert.equal(rivalList.total, 1);
  assert.equal(rivalList.rows[0]?.learnerId, "lrn_9");

  // Rival probing the demo class with its own period sees nothing (tenant scope).
  const probe = await listRecords(rival, db, { classGroupId: "cls_1", periodId: rivalPeriodId });
  assert.equal(probe.total, 0);

  // The grid filter is class × period: learnerId alone is not enough.
  await assert.rejects(() => listRecords(demo, db, { learnerId: "lrn_1", periodId: demoPeriodId }), ValidationError);
  await assert.rejects(() => listRecords(demo, db, { periodId: demoPeriodId }), ValidationError);
});

test("learnerReport totals and average match the fixture and never exposes a rank", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const periodId = await makeOpenPeriod(ctx, db);

  await enterMark(ctx, db, { ...baseMark, periodId, score: 80, comment: "Strong comprehension" });
  await enterMark(ctx, db, { ...baseMark, periodId, learningAreaId: "are_2", score: 65.5 });
  await enterMark(ctx, db, { ...baseMark, periodId, learningAreaId: "are_3", score: 90 });

  const report = await learnerReport(ctx, db, { learnerId: "lrn_1", periodId });

  assert.equal(report.recordedAreas, 3);
  assert.equal(report.scoredAreas, 3);
  assert.equal(report.totalScore, 235.5); // 80 + 65.5 + 90
  assert.equal(report.averageScore, 78.5); // 235.5 / 3
  const areas = report.areas as Array<{ learningAreaName: string; score: number; remarks: string | null }>;
  assert.equal(areas.length, 3);
  assert.equal(areas[0]?.learningAreaName, "English");
  assert.equal(areas[1]?.learningAreaName, "Mathematics");
  assert.equal(areas[0]?.remarks, "Strong comprehension");
  assert.ok(!("rank" in report), "rank must not exist - learner ranking is out of MVP scope");
  assert.ok(!("rank" in (areas[0] ?? {})));

  // A learner without marks yields an empty, zeroed report and no audit row.
  const empty = await learnerReport(ctx, db, { learnerId: "lrn_2", periodId });
  assert.equal(empty.recordedAreas, 0);
  assert.equal(empty.totalScore, 0);
  assert.equal(empty.averageScore, null);
  const reportReads = store.audit.filter((a) => /report/.test(a.action)).length;
  assert.equal(reportReads, 0);
});
