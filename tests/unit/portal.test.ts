/**
 * SchoolManSys - parent portal tests (audit Ch.5 §5.4): guardian-link scoping
 * is the security boundary — a guardian only ever sees their own children.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { listChildrenForGuardian, childFeeSummary, childAttendanceSummary, childResultsSummary } from "../../src/modules/portal/service.ts";
import { NotFoundError } from "../../src/lib/tenancy/errors.ts";

function makeDb() {
  const guardians = [
    { id: "g1", tenantId: "t1", schoolId: "s1", firstName: "Grace", lastName: "Ochieng", phoneNumber: "254700111222" },
  ];
  const links = [{ id: "link-1", tenantId: "t1", guardianId: "g1", learnerId: "learner-1" }];
  const learners = [
    { id: "learner-1", admissionNumber: "ADM/1", firstName: "Ada", lastName: "Ochieng", status: "ACTIVE", classGroupName: "Grade 4 - Blue" },
  ];
  const invoices = [
    { id: "inv-1", invoiceNumber: "INV/2026/0001", termName: "Term 1", totalAmount: 12000, amountPaid: 5000, status: "PARTIALLY_PAID", dueDate: new Date("2026-02-01") },
  ];
  const payments = [
    { id: "pay-1", reference: "PAY/2026/0001", amount: 5000, status: "CONFIRMED", method: "MPESA", paidAt: new Date("2026-01-15") },
  ];
  const attendance = [
    { id: "ar-1", sessionDate: new Date("2026-12-01"), status: "PRESENT", remarks: null },
    { id: "ar-2", sessionDate: new Date("2026-11-30"), status: "ABSENT", remarks: "Sick" },
    { id: "ar-3", sessionDate: new Date("2026-11-29"), status: "PRESENT", remarks: null },
    { id: "ar-4", sessionDate: new Date("2026-11-28"), status: "LATE", remarks: null },
  ];
  const records = [
    { learningAreaName: "Mathematics", periodName: "Opener", score: 82, grade: null },
    { learningAreaName: "Mathematics", periodName: "Midterm", score: 68, grade: null },
  ];
  const bands = [
    { code: "EXCEEDING", label: "Exceeding Expectation", minScore: 80, maxScore: 100, sortOrder: 1 },
    { code: "MEETING", label: "Meeting Expectation", minScore: 65, maxScore: 79.99, sortOrder: 2 },
    { code: "APPROACHING", label: "Approaching Expectation", minScore: 50, maxScore: 64.99, sortOrder: 3 },
  ];
  return {
    findGuardiansByUserId: async (userId: string) => (userId === "guardian-user" ? guardians : []),
    findGuardianLink: async (_t: string, guardianId: string, learnerId: string) =>
      links.find((l) => l.guardianId === guardianId && l.learnerId === learnerId) ?? null,
    listLearnersForGuardian: async () => learners,
    listInvoicesForLearner: async () => invoices,
    listPaymentsForLearner: async () => payments,
    listAttendanceForLearner: async (_t: string, _l: string, take: number) => attendance.slice(0, take),
    listRecordsForLearnerTerm: async () => records,
    findTermById: async (id: string) => (id === "term-1" ? { id, tenantId: "t1", name: "Term 1", code: "2026-T1" } : null),
    listTermsForSchoolYear: async () => [{ id: "term-1", name: "Term 1", code: "2026-T1", isCurrent: true }],
    listGradingBandsForLearner: async () => bands,
    writeAudit: async () => {},
  };
}

test("a guardian sees exactly their linked children", async () => {
  const children = await listChildrenForGuardian(makeDb(), "guardian-user");
  assert.equal(children.length, 1);
  assert.equal(children[0]!.name, "Ada Ochieng");
  assert.equal(children[0]!.classGroupName, "Grade 4 - Blue");
});

test("fee summary scopes to linked learners and computes balances", async () => {
  const db = makeDb();
  const summary = await childFeeSummary(db, "guardian-user", "learner-1");
  assert.equal(summary.invoices[0]!.balance, 7000);
  assert.equal(summary.totalBilled, 12000);
  assert.equal(summary.totalPaid, 5000);
  assert.equal(summary.totalBalance, 7000);
  assert.equal(summary.payments[0]!.method, "MPESA");
});

test("a guardian who is NOT linked to the learner gets NotFound (no data leak)", async () => {
  const db = makeDb();
  await assert.rejects(childFeeSummary(db, "guardian-user", "learner-OTHER"), NotFoundError);
  await assert.rejects(childAttendanceSummary(db, "guardian-user", "learner-OTHER"), NotFoundError);
  await assert.rejects(childResultsSummary(db, "guardian-user", "learner-OTHER", "term-1"), NotFoundError);
  // And an unauthenticated/garbage user id sees an empty child list (the
  // screen renders "no children linked"; the per-child guards still throw).
  assert.deepEqual(await listChildrenForGuardian(makeDb(), "nobody"), []);
});

test("attendance summary counts present/absent/late", async () => {
  const summary = await childAttendanceSummary(makeDb(), "guardian-user", "learner-1");
  assert.equal(summary.present, 2);
  assert.equal(summary.absent, 1);
  assert.equal(summary.late, 1);
  assert.equal(summary.days.length, 4);
});

test("results summary maps averages to the school's bands", async () => {
  const results = await childResultsSummary(makeDb(), "guardian-user", "learner-1", "term-1");
  const math = results.areas.find((a) => a.learningAreaName === "Mathematics")!;
  assert.equal(math.average, 75);
  assert.equal(math.band, "Meeting Expectation");
  assert.equal(results.overallAverage, 75);
  assert.equal(results.bands.length, 3);
});
