/**
 * SchoolManSys - term report card + grading bands tests (audit Ch.5 §5.3):
 * aggregation across periods, band mapping, scale replacement validation.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { termReportCard, setGradingBands, type ReportCardDb, type GradingBandInput } from "../../src/modules/assessment/report-card.ts";
import { NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

function makeDb(overrides: Partial<ReportCardDb> = {}) {
  const bands = [
    { id: "b1", tenantId: "t1", schoolId: "s1", code: "EXCEEDING", label: "Exceeding Expectation", minScore: 80, maxScore: 100, sortOrder: 1 },
    { id: "b2", tenantId: "t1", schoolId: "s1", code: "MEETING", label: "Meeting Expectation", minScore: 65, maxScore: 79.99, sortOrder: 2 },
    { id: "b3", tenantId: "t1", schoolId: "s1", code: "APPROACHING", label: "Approaching Expectation", minScore: 50, maxScore: 64.99, sortOrder: 3 },
  ];
  const records = [
    { learningAreaId: "la-1", learningAreaName: "Mathematics", assessmentPeriodId: "p1", periodName: "Opener", score: 80, grade: null, remarks: null, recordedAt: new Date("2026-01-20") },
    { learningAreaId: "la-1", learningAreaName: "Mathematics", assessmentPeriodId: "p2", periodName: "Midterm", score: 70, grade: null, remarks: null, recordedAt: new Date("2026-02-20") },
    { learningAreaId: "la-2", learningAreaName: "English", assessmentPeriodId: "p1", periodName: "Opener", score: 55, grade: null, remarks: "Reads well aloud", recordedAt: new Date("2026-01-21") },
    { learningAreaId: "la-3", learningAreaName: "Kiswahili", assessmentPeriodId: "p1", periodName: "Opener", score: null, grade: null, remarks: null, recordedAt: new Date("2026-01-22") },
  ];
  const audits: string[] = [];
  const db: ReportCardDb = {
    findLearnerById: async (id: string) =>
      id === "learner-1" ? { id, tenantId: "t1", schoolId: "s1", admissionNumber: "ADM/1", firstName: "Ada", lastName: "Ochieng", status: "ACTIVE" } : null,
    findTermById: async (id: string) => (id === "term-1" ? { id, tenantId: "t1", name: "Term 1", code: "2026-T1", academicYearId: "y1" } : null),
    listRecordsForLearnerTerm: async () => records,
    listGradingBands: async () => bands,
    replaceGradingBands: async () => {},
    writeAudit: async (entry: { action: string }) => {
      audits.push(entry.action);
    },
    ...overrides,
  };
  return { db, bands, audits };
}

function ctx(perms = ["assessment.reports.view", "assessment.periods.manage"]): TenantContext {
  return {
    userId: "u1", tenantId: "t1", schoolId: "s1", membershipId: "m1",
    membershipStatus: "ACTIVE", roleCodes: [], permissions: new Set(perms),
  } as unknown as TenantContext;
}

test("termReportCard aggregates areas, averages and bands across periods", async () => {
  const { db } = makeDb();
  const card = await termReportCard(ctx(), db, { learnerId: "learner-1", termId: "term-1" });
  assert.equal(card.learner.name, "Ada Ochieng");
  assert.equal(card.term.name, "Term 1");
  const math = card.areas.find((a) => a.learningAreaName === "Mathematics")!;
  assert.equal(math.average, 75); // (80+70)/2
  assert.equal(math.band, "Meeting Expectation");
  const english = card.areas.find((a) => a.learningAreaName === "English")!;
  assert.equal(english.average, 55);
  assert.equal(english.band, "Approaching Expectation");
  assert.equal(card.overallAverage, Math.round(((75 + 55) / 2) * 100) / 100);
  assert.equal(card.overallBand, "Meeting Expectation");
  assert.equal(card.gradedAreas, 2);
  assert.equal(card.unrecordedAreas, 1); // Kiswahili has no score yet
});

test("an unconfigured grading scale is a NotFound, not a silent pass", async () => {
  const { db } = makeDb({ listGradingBands: async () => [] });
  await assert.rejects(termReportCard(ctx(), db, { learnerId: "learner-1", termId: "term-1" }), NotFoundError);
});

test("cross-tenant learner ids are NotFound (the IDOR guard holds on reports)", async () => {
  const { db } = makeDb({ findLearnerById: async (id) => (id === "learner-1" ? { id, tenantId: "t2", schoolId: "s2", admissionNumber: "X", firstName: "A", lastName: "B", status: "ACTIVE" } : null) });
  await assert.rejects(termReportCard(ctx(), db, { learnerId: "learner-1", termId: "term-1" }), NotFoundError);
});

test("setGradingBands replaces the scale wholesale and audits", async () => {
  const { db, audits } = makeDb();
  const bands: GradingBandInput[] = [
    { code: "LEVEL_1", label: "Exceeding", minScore: 74, maxScore: 100, sortOrder: 1 },
    { code: "LEVEL_2", label: "Meeting", minScore: 58, maxScore: 73.99, sortOrder: 2 },
    { code: "LEVEL_3", label: "Approaching", minScore: 41, maxScore: 57.99, sortOrder: 3 },
    { code: "LEVEL_4", label: "Below", minScore: 0, maxScore: 40.99, sortOrder: 4 },
  ];
  const result = await setGradingBands(ctx(), db, bands);
  assert.equal(result.replaced, 4);
  assert.ok(audits.includes("assessment.grading_bands_set"));
});

test("setGradingBands validates ranges, duplicates and codes", async () => {
  const { db } = makeDb();
  await assert.rejects(
    setGradingBands(ctx(), db, [
      { code: "bad code", label: "Bad", minScore: 0, maxScore: 100, sortOrder: 1 },
    ]),
    ValidationError,
  );
  await assert.rejects(
    setGradingBands(ctx(), db, [
      { code: "A", label: "A", minScore: 90, maxScore: 50, sortOrder: 1 },
      { code: "A", label: "Dup", minScore: 0, maxScore: 10, sortOrder: 2 },
    ]),
    ValidationError,
  );
  await assert.rejects(setGradingBands(ctx(), db, []), ValidationError);
});
