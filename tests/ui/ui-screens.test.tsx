/**
 * Screen smoke tests — every CONTRACT.md screen renders with fixtures through
 * renderToString, and the permission rule is asserted: actions the context's
 * permission set does not allow are ABSENT from the DOM, not disabled.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToString } from "react-dom/server";
import { LearnersListScreen } from "../../src/app/learners/screen.tsx";
import { RegisterLearnerScreen, normalizeKenyanPhone, validateRegisterDraft } from "../../src/app/learners/new/screen.tsx";
import { LearnerDetailScreen } from "../../src/app/learners/[id]/screen.tsx";
import { RegisterTakingScreen, canComplete, defaultMarks } from "../../src/app/attendance/register/screen.tsx";
import { MarksEntryScreen, scoreValid } from "../../src/app/assessment/marks/screen.tsx";
import { SchoolSetupScreen } from "../../src/app/school/setup/screen.tsx";
import { FeeStructureBuilderScreen } from "../../src/app/finance/fees/structures/screen.tsx";
import { FeeAssignmentScreen, chargePreview } from "../../src/app/finance/fees/assignments/screen.tsx";
import { InvoiceRunScreen, invoiceTotal } from "../../src/app/finance/invoices/run/screen.tsx";
import { PaymentDeskScreen, ReceiptPrint, needsMpesaCode, validateAllocation } from "../../src/app/finance/payments/screen.tsx";
import { AdmissionsDeskScreen, legalApplicationActions, legalEnquiryTargets } from "../../src/app/admissions/desk/screen.tsx";
import { TeamDirectoryScreen, membershipActions } from "../../src/app/team/screen.tsx";
import { PlatformConsoleScreen, legalTenantTransitions } from "../../src/app/platform/tenants/screen.tsx";

const J = (el: React.ReactElement) => renderToString(el);
const OWNER = ["learners.view", "learners.create", "learners.archive", "attendance.sessions.take",
  "attendance.records.update", "assessment.records.record", "assessment.records.view", "finance.fees.manage",
  "finance.invoices.view", "finance.invoices.issue", "finance.payments.record", "finance.payments.allocate",
  "finance.receipts.issue", "admissions.enquiries.manage", "admissions.applications.decide",
  "admissions.applications.convert", "identity.memberships.view", "identity.memberships.manage",
  "identity.invitations.manage", "identity.audit.view", "platform.tenants.manage", "school.years.manage"];

const CLASSES = [{ id: "cls_g4_blue", name: "Grade 4 - Blue" }];

test("learners list gates the register action and renders rows + pagination", () => {
  const row = { id: "l1", admissionNumber: "ADM/2026/0001", firstName: "Amina", lastName: "Otieno", status: "ACTIVE", classGroupName: "Grade 4 - Blue", admissionDate: "2026-01-12" };
  const withCreate = J(<LearnersListScreen rows={[row]} total={1} page={1} pageSize={20} filters={{}} classes={CLASSES} perms={["learners.view", "learners.create"]} />);
  assert.ok(withCreate.includes("ADM/2026/0001") && withCreate.includes("Amina Otieno") && withCreate.includes("Register learner"));
  const viewOnly = J(<LearnersListScreen rows={[row]} total={1} page={1} pageSize={20} filters={{}} classes={CLASSES} perms={["learners.view"]} />);
  assert.ok(!viewOnly.includes("Register learner"));
});

test("register learner: client validation mirrors the server (age 2–21, Kenyan phone)", () => {
  assert.equal(normalizeKenyanPhone("0712 345 678"), "+254712345678");
  assert.equal(normalizeKenyanPhone("+254712345678"), "+254712345678");
  assert.equal(normalizeKenyanPhone("12345"), "");

  const valid = validateRegisterDraft({
    firstName: "Amina", lastName: "Otieno", dateOfBirth: "2016-03-14", gender: "FEMALE",
    classGroupId: "cls_g4_blue", guardians: [{ firstName: "Grace", lastName: "Otieno", phoneNumber: "0712 345 678", relationship: "MOTHER" }],
  });
  assert.deepEqual(valid, {});

  const underAge = validateRegisterDraft({ firstName: "A", lastName: "B", dateOfBirth: "2025-06-01", gender: "FEMALE", classGroupId: "c", guardians: [{ firstName: "G", lastName: "O", phoneNumber: "+254712345678", relationship: "MOTHER" }] });
  assert.ok(underAge.dateOfBirth!.includes("2 and 21"));

  const badPhone = validateRegisterDraft({ firstName: "A", lastName: "B", dateOfBirth: "2016-03-14", gender: "FEMALE", classGroupId: "c", guardians: [{ firstName: "G", lastName: "O", phoneNumber: "123", relationship: "MOTHER" }] });
  assert.ok("guardians.0.phoneNumber" in badPhone);

  const screen = J(<RegisterLearnerScreen classes={CLASSES} draft={{ firstName: "Amina", lastName: "Otieno", dateOfBirth: "2016-03-14", gender: "FEMALE", classGroupId: "cls_g4_blue", guardians: [{ firstName: "Grace", lastName: "Otieno", phoneNumber: "0712 345 678", relationship: "MOTHER" }] }} perms={OWNER} />);
  assert.ok(!screen.includes("disabled") && screen.includes("Register learner"));
  const invalid = J(<RegisterLearnerScreen classes={CLASSES} draft={{ dateOfBirth: "2025-06-01" }} perms={OWNER} />);
  assert.ok(invalid.includes("disabled") && invalid.includes("between 2 and 21"));
});

test("learner detail shows the Exit action only for learners.archive holders", () => {
  const learner = { id: "l1", admissionNumber: "ADM/2026/0001", firstName: "Amina", lastName: "Otieno", status: "ACTIVE", classGroupName: "Grade 4 - Blue" };
  assert.ok(J(<LearnerDetailScreen learner={learner} perms={OWNER} />).includes("Exit learner"));
  assert.ok(!J(<LearnerDetailScreen learner={learner} perms={["learners.view"]} />).includes("Exit learner"));
});

test("register taking: default PRESENT, complete gating, corrections mode + EXCUSED caption", () => {
  const learners = [
    { id: "l1", admissionNumber: "ADM/2026/0001", fullName: "Amina Otieno" },
    { id: "l2", admissionNumber: "ADM/2026/0002", fullName: "Brian Kimani" },
  ];
  assert.deepEqual(Object.values(defaultMarks(["l1", "l2"])).map((m) => m.status), ["PRESENT", "PRESENT"]);
  assert.equal(canComplete(defaultMarks(["l1", "l2"]), ["l1", "l2"]), true);
  assert.equal(canComplete({ l1: { learnerId: "l1", status: "PRESENT" } }, ["l1", "l2"]), false);

  const open = J(<RegisterTakingScreen session={{ id: "s1", className: "Grade 4 - Blue", sessionDate: "2026-12-07", status: "IN_PROGRESS", note: null }} classLabel="Grade 4 - Blue" learners={learners} marks={defaultMarks(["l1", "l2"])} perms={OWNER} />);
  assert.ok(open.includes("Complete session") && !open.includes("Create register"));

  const done = J(<RegisterTakingScreen session={{ id: "s1", className: "Grade 4 - Blue", sessionDate: "2026-12-07", status: "COMPLETED", note: null }} learners={learners} marks={defaultMarks(["l1", "l2"])} perms={OWNER} />);
  assert.ok(done.includes("read-only") && done.includes("Correction") || done.includes("correction dialog"));

  const noReport = J(<RegisterTakingScreen session={{ id: "s1", className: "C", sessionDate: "2026-12-07", status: "PENDING", note: null }} learners={[]} marks={{}} perms={OWNER} report={{ present: 3, absent: 1, late: 2, excused: 1, rate: 62.5 }} />);
  assert.ok(noReport.includes("EXCUSED is excluded from the denominator"));
});

test("marks entry: editable only while OPEN, report shows total + average without rank", () => {
  const base = {
    periods: [{ id: "p1", name: "Mid Term", status: "OPEN" }],
    selectedPeriodId: "p1",
    classGroups: CLASSES,
    selectedClassGroupId: "cls_g4_blue",
    areas: [{ id: "a1", code: "ENG", name: "English" }, { id: "a2", code: "MAT", name: "Mathematics" }],
    learners: [{ id: "l1", admissionNumber: "ADM/2026/0001", fullName: "Amina Otieno" }],
    records: { "l1:a1": { score: 78.5, remarks: "Good grasp of fractions" } },
    perms: OWNER,
  };
  assert.equal(scoreValid(78.5), true);
  assert.equal(scoreValid(100.001), false);
  assert.equal(scoreValid(12.345), false);

  const open = J(<MarksEntryScreen {...base} />);
  assert.ok(open.includes("Save grid") && open.includes("78.5"));
  const closed = J(<MarksEntryScreen {...base} periods={[{ id: "p1", name: "Mid Term", status: "CLOSED" }]} selectedPeriodId="p1" />);
  assert.ok(closed.includes("Read-only") || closed.includes("not OPEN"));
  const report = J(<MarksEntryScreen {...base} report={{ learnerName: "Amina Otieno", areas: [{ code: "ENG", name: "English", score: 80, remarks: null }], totalScore: 145.5, averageScore: 72.75, recordedAreas: 2 }} />);
  assert.ok(report.includes("72.75") && report.includes("Average") && report.includes("intentionally absent"));
});

test("school setup gates wizard steps per permission", () => {
  const props = {
    year: { code: "2026", name: "Academic Year 2026", startDate: "2026-01-05", endDate: "2026-11-20", status: "ACTIVE", isCurrent: true },
    terms: [{ id: "t1", code: "2026-T1", name: "Term 1", startDate: "2026-01-05", endDate: "2026-04-03", status: "ACTIVE", isCurrent: true }],
    levels: [{ id: "e1", code: "G4", name: "Grade 4", sequence: 4 }],
    classes: [{ id: "c1", name: "Grade 4 - Blue", levelName: "Grade 4", stream: "Blue", capacity: 40 }],
    areas: [{ id: "a1", code: "MAT", name: "Mathematics", levelName: "Grade 4", isCore: true }],
    slots: [{ dayOfWeek: 1, startTime: "08:00", endTime: "08:40", areaName: "Mathematics", staffName: "Ms. Wanjiku", classroom: "B4", clash: false }],
  };
  const owner = J(<SchoolSetupScreen {...props} perms={["school.years.manage", "school.settings.manage", "school.classes.manage", "school.learningareas.manage", "school.timetable.manage"]} />);
  assert.ok(owner.includes("Academic year") && owner.includes("Timetable") && owner.includes("Mathematics"));
  const yearsOnly = J(<SchoolSetupScreen {...props} perms={["school.years.manage"]} />);
  assert.ok(yearsOnly.includes("Academic year") && !yearsOnly.includes("Step 4"));
});

test("fee structure builder: gated, renders items and the running total", () => {
  const props = {
    terms: [{ id: "t1", name: "Term 1 2026" }],
    classGroups: CLASSES,
    selectedTermId: "t1",
    selectedClassGroupId: "cls_g4_blue",
    structures: [{ id: "s1", name: "Grade 4 Term 1 Core", classGroupName: "Grade 4 - Blue", totalAmount: 15000.75, isActive: true }],
    selectedStructure: {
      id: "s1", name: "Grade 4 Term 1 Core", totalAmount: 15000.75,
      items: [{ id: "i1", name: "Tuition", amount: 12000.5, feeCategoryId: null, isMandatory: true, sortOrder: 1 }, { id: "i2", name: "Activity", amount: 3000.25, feeCategoryId: "cat1", isMandatory: false, sortOrder: null }],
      categories: [{ id: "cat1", name: "General Fees" }],
    },
    perms: OWNER,
  };
  const html = J(<FeeStructureBuilderScreen {...props} />);
  assert.ok(html.includes("Tuition") && html.includes("KES 15,000.75") && html.includes("General Fees"));
  assert.ok(!J(<FeeStructureBuilderScreen {...props} perms={["learners.view"]} />).includes("Tuition"));
});

test("fee assignment: override collapses the preview to one structure-level line", () => {
  const structure = { id: "s1", name: "Grade 4 Term 1 Core", termName: "Term 1", classGroupName: "Grade 4 - Blue", totalAmount: 15000.75, items: [{ name: "Tuition", amount: 12000.5 }, { name: "Activity", amount: 3000.25 }] };
  assert.deepEqual(chargePreview(structure, false), [{ description: "Tuition", amount: 12000.5 }, { description: "Activity", amount: 3000.25 }]);
  assert.deepEqual(chargePreview(structure, true, 8500), [{ description: "Grade 4 Term 1 Core", amount: 8500 }]);
  const html = J(<FeeAssignmentScreen search="Amina" learners={[{ id: "l1", admissionNumber: "ADM/2026/0001", fullName: "Amina Otieno" }]} selectedLearnerId="l1" assignments={[{ id: "a1", learnerName: "Amina Otieno", structureName: "Grade 4 Term 1 Core", termName: "Term 1", customAmountOverride: null, status: "ACTIVE", assignedAt: "2026-01-05", startDate: "2026-01-05" }]} structures={[structure]} draft={{ structureId: "s1", overrideOn: false }} conflict="The learner already has an active fee assignment for this structure" perms={OWNER} />);
  assert.ok(html.includes("Tuition") && html.includes("already has an active fee assignment") && html.includes("Cancel"));
});

test("invoice run: charge preview totals exactly and empty charges disable generate", () => {
  const lines = [{ description: "Tuition", quantity: 1, unitAmount: 12000.5 }, { description: "Activity", quantity: 1, unitAmount: 3000.25 }];
  assert.equal(invoiceTotal(lines), 15000.75);
  const base = {
    terms: [{ id: "t1", name: "Term 1 2026" }],
    learners: [{ id: "l1", admissionNumber: "ADM/2026/0001", fullName: "Amina Otieno" }],
    selectedTermId: "t1",
    selectedLearnerId: "l1",
    invoices: [{ id: "iv1", invoiceNumber: "INV/2026/0001", learnerName: "Amina Otieno", termName: "Term 1 2026", totalAmount: 15000.75, amountPaid: 0, status: "DRAFT", dueDate: "2026-04-03" }],
    perms: OWNER,
  };
  const withLines = J(<InvoiceRunScreen {...base} chargeLines={lines} />);
  assert.ok(withLines.includes("KES 15,000.75") && withLines.includes("Issue"));
  const empty = J(<InvoiceRunScreen {...base} chargeLines={[]} />);
  assert.ok(empty.includes("409") && empty.includes("disabled"));
});

test("payment desk: M-Pesa box appears only for MPESA; allocation pre-check mirrors invariants 1–3", () => {
  assert.equal(needsMpesaCode("MPESA"), true);
  assert.equal(needsMpesaCode("CASH"), false);

  const balances = { inv_a: 6000.05, inv_b: 4000.05 };
  assert.deepEqual(validateAllocation([{ invoiceId: "inv_a", amount: 6000.05 }, { invoiceId: "inv_b", amount: 4000.05 }], 10000.10, balances, "CONFIRMED"), []);
  assert.ok(validateAllocation([{ invoiceId: "inv_a", amount: 7000 }], 10000.10, balances, "CONFIRMED")[0].includes("outstanding balance"));
  assert.ok(validateAllocation([{ invoiceId: "inv_a", amount: 6000.05 }, { invoiceId: "inv_b", amount: 4000.05 }], 9000, balances, "CONFIRMED").some((e) => e.includes("remainder")));
  assert.ok(validateAllocation([{ invoiceId: "inv_a", amount: 100 }], 10000.10, balances, "PENDING").some((e) => e.includes("CONFIRMED")));
  assert.ok(validateAllocation([{ invoiceId: "inv_a", amount: 10 }, { invoiceId: "inv_a", amount: 10 }], 10000.10, balances, "CONFIRMED").some((e) => e.includes("duplicate")));

  const desk = J(<PaymentDeskScreen method="MPESA" learners={[{ id: "l1", admissionNumber: "ADM/2026/0001", fullName: "Amina Otieno" }]} payments={[{ id: "p1", reference: "PAY/2026/0001", learnerName: "Amina Otieno", amount: 15000.75, method: "MPESA", status: "PENDING", paidAt: "2026-12-07", unallocated: 15000.75 }]} invoiceBalances={[{ id: "inv_a", invoiceNumber: "INV/2026/0001", status: "ISSUED", outstanding: 15000.75 }, { id: "inv_b", invoiceNumber: "INV/2026/0002", status: "ISSUED", outstanding: 0 }]} receipt={null} perms={OWNER} />);
  assert.ok(desk.includes("M-Pesa receipt code") && desk.includes('name="mpesaCode"') && desk.includes("Confirm"));

  const cash = J(<PaymentDeskScreen method="CASH" learners={[]} payments={[{ id: "p1", reference: "PAY/2026/0001", learnerName: "Amina Otieno", amount: 5000, method: "CASH", status: "CONFIRMED", paidAt: "2026-12-07", unallocated: 5000 }]} invoiceBalances={[{ id: "inv_a", invoiceNumber: "INV/2026/0001", status: "ISSUED", outstanding: 5000 }, { id: "inv_b", invoiceNumber: "INV/2026/0002", status: "ISSUED", outstanding: 0 }]} receipt={{ receiptNumber: "REC/2026/0001", payerName: "Amina Otieno", amount: 5000, method: "CASH", issuedAt: "2026-12-07", reference: "PAY/2026/0001" }} perms={OWNER} />);
  assert.ok(!cash.includes('name="mpesaCode"') && cash.includes("REC/2026/0001"));
  const receiptHtml = J(<ReceiptPrint receipt={{ receiptNumber: "REC/2026/0001", payerName: "Amina Otieno", amount: 15000.75, method: "MPESA", issuedAt: "2026-12-07", reference: "PAY/2026/0001" }} />);
  assert.ok(receiptHtml.includes("KES 15,000.75") && receiptHtml.includes("SBK4QR7XYZ1") === false);
});

test("admissions desk: state-machine buttons and the double conversion guard", () => {
  assert.deepEqual(legalEnquiryTargets("NEW"), ["FOLLOW_UP", "CLOSED"]);
  assert.deepEqual(legalEnquiryTargets("CONVERTED"), []);
  assert.deepEqual(legalApplicationActions("RECEIVED"), ["UNDER_REVIEW", "WITHDRAWN"]);
  assert.deepEqual(legalApplicationActions("ACCEPTED"), ["CONVERTED"]);
  assert.deepEqual(legalApplicationActions("CONVERTED"), []);

  const accepted = {
    enquiries: [], applications: [{ id: "app1", applicationNumber: "APP/2026/0001", applicantName: "Amina Otieno", status: "ACCEPTED", decidedAt: "2026-03-01" }],
    selectedApplication: { id: "app1", applicantName: "Amina Otieno", targetClassName: "Grade 4 - Blue", decisions: [{ decision: "ACCEPTED", notes: null, decidedAt: "2026-03-01" }] },
  };
  const withBoth = J(<AdmissionsDeskScreen {...accepted} perms={["admissions.applications.decide", "admissions.applications.convert", "learners.create"]} />);
  assert.ok(withBoth.includes("Enrol Amina Otieno"));
  const withoutLearners = J(<AdmissionsDeskScreen {...accepted} perms={["admissions.applications.decide", "admissions.applications.convert"]} />);
  assert.ok(withoutLearners.includes("disabled"));
});

test("team directory: self-row disabled, invite token warning, audit gated", () => {
  assert.deepEqual(membershipActions("ACTIVE", false).map((a) => a.target), ["SUSPENDED", "REVOKED"]);
  assert.ok(membershipActions("ACTIVE", true).every((a) => a.disabled));
  assert.deepEqual(membershipActions("REVOKED", false), []);

  const base = {
    memberships: [
      { id: "m1", userName: "Grace Otieno", userEmail: "grace@k.ac.ke", roles: ["SCHOOL_OWNER"], status: "ACTIVE", isSelf: false },
      { id: "m2", userName: "Peter Njoroge", userEmail: "peter@k.ac.ke", roles: ["TEACHER"], status: "INVITED", isSelf: false },
    ],
    invitations: [{ id: "i1", email: "t@k.ac.ke", type: "STAFF", status: "PENDING", expiresAt: "2026-12-14" }],
    roles: [{ id: "r1", code: "TEACHER", name: "Teacher" }],
  };
  const owner = J(<TeamDirectoryScreen {...base} auditRows={[{ id: "au1", action: "identity.invitation_created", entityType: "Invitation", entityId: "i1", actorUserId: "u1", createdAt: "2026-12-07" }]} perms={OWNER} />);
  assert.ok(owner.includes("Works once") && owner.includes("identity.invitation_created") && owner.includes("Activate") && owner.includes("SUSPENDED"));
  const reader = J(<TeamDirectoryScreen {...base} auditRows={[]} perms={["identity.memberships.view"]} />);
  assert.ok(!reader.includes("Works once") && !reader.includes("identity.invitation_created"));
});

test("platform console: lifecycle transitions and archived read-only", () => {
  assert.deepEqual(legalTenantTransitions("ACTIVE"), ["SUSPENDED", "ARCHIVED"]);
  assert.deepEqual(legalTenantTransitions("SUSPENDED"), ["ACTIVE", "ARCHIVED"]);
  assert.deepEqual(legalTenantTransitions("ARCHIVED"), []);
  assert.deepEqual(legalTenantTransitions("PROVISIONING"), []);

  const tenants = [
    { id: "t1", name: "Kilimani Education Group", slug: "kilimani-group", status: "ACTIVE", plan: "GROWTH" },
    { id: "t2", name: "Old School", slug: "old-school", status: "ARCHIVED", plan: "PILOT" },
  ];
  const html = J(<PlatformConsoleScreen tenants={tenants} statusFilter="ACTIVE" perms={OWNER} />);
  assert.ok(html.includes("Suspend (reason required)") && html.includes("read-only — archived is terminal") && html.includes("Provisioning wizard"));
  assert.ok(!J(<PlatformConsoleScreen tenants={tenants} perms={["platform.tenants.view"]} />).includes("Provisioning wizard"));
});
