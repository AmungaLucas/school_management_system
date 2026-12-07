/**
 * SchoolManSys - CSV exports tests (audit Ch.5 §5.5): escaping, class lists,
 * fee statements, EMIS/KNEC templates, permission + tenant scoping.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { toCsv, classListCsv, feeStatementCsv, ministryEmisCsv } from "../../src/modules/exports/service.ts";
import { ForbiddenError, NotFoundError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

test("toCsv quotes commas, quotes and newlines per RFC-4180", () => {
  const csv = toCsv([
    ["Name", "Note"],
    ["Plain", "ok"],
    ["Comma, inside", "Quote \" inside"],
    ["New\nline", "CRLF\r\nhandled"],
  ]);
  // Line-oriented asserts (the CRLF field makes naive splitting ambiguous).
  assert.ok(csv.includes("Plain,ok"));
  assert.ok(csv.includes('"Comma, inside","Quote "" inside"'));
  assert.ok(csv.includes('"New\nline","CRLF\r\nhandled"'));
  assert.ok(csv.endsWith("\r\n"));
});

function ctx(perms = ["learners.view", "finance.invoices.view"]): TenantContext {
  return {
    userId: "u1", tenantId: "t1", schoolId: "s1", membershipId: "m1",
    membershipStatus: "ACTIVE", roleCodes: [], permissions: new Set(perms),
  } as unknown as TenantContext;
}

function makeDb() {
  return {
    findClassGroup: async () => ({ id: "cg-1", name: "Grade 4 - Blue", academicYearId: "y1" }),
    listEnrolmentsForClass: async () => [
      { learnerId: "l1", admissionNumber: "ADM/1", firstName: "Ada", lastName: "Ochieng", gender: "FEMALE", dateOfBirth: new Date("2017-03-12"), enrolmentDate: new Date("2026-01-06"), status: "ACTIVE" },
      { learnerId: "l2", admissionNumber: "ADM/2", firstName: "Brian", middleName: "K", lastName: "Wekesa", gender: "MALE", dateOfBirth: null, enrolmentDate: new Date("2026-01-06"), status: "ACTIVE" },
    ],
    findLearnerById: async (id: string) =>
      id === "learner-1" ? { id, tenantId: "t1", admissionNumber: "ADM/1", firstName: "Ada", lastName: "Ochieng" } : null,
    listInvoicesForLearner: async () => [
      { invoiceNumber: "INV/2026/0001", termName: "Term 1", issueDate: new Date("2026-01-06"), dueDate: new Date("2026-02-06"), totalAmount: 12000, amountPaid: 5000, status: "PARTIALLY_PAID" },
    ],
    listPaymentsForLearner: async () => [
      { reference: "PAY/2026/0001", amount: 5000, status: "CONFIRMED", method: "MPESA", paidAt: new Date("2026-01-15") },
    ],
    listEnrolmentsForSchool: async () => [
      { admissionNumber: "ADM/1", firstName: "Ada", lastName: "Ochieng", gender: "FEMALE", dateOfBirth: new Date("2017-03-12"), levelName: "Grade 4", className: "Grade 4 - Blue", status: "ACTIVE", guardianPhone: "254700111222" },
    ],
    findSchoolById: async () => ({ id: "s1", name: "Demo School", moeRegistrationNumber: "MOE/2016/001", county: "Nairobi" }),
  };
}

test("classListCsv builds the register sheet with names and genders", async () => {
  const result = await classListCsv(ctx(), makeDb(), { classGroupId: "cg-1" });
  assert.match(result.csv, /Admission Number/);
  assert.match(result.csv, /ADM\/1,Ada Ochieng,FEMALE/);
  assert.match(result.csv, /Brian K Wekesa/);
  assert.match(result.filename, /class-list-Grade-4---Blue|class-list/);
  assert.equal(result.rowCount, 2);
});

test("feeStatementCsv lists invoices, payments and totals", async () => {
  const result = await feeStatementCsv(ctx(), makeDb(), { learnerId: "learner-1" });
  assert.match(result.csv, /Fee statement - Ada Ochieng/);
  assert.match(result.csv, /INV\/2026\/0001/);
  assert.match(result.csv, /PAY\/2026\/0001/);
  assert.match(result.csv, /billed 12000 - paid 5000 - balance 7000/);
});

test("ministry returns render school header, rows and gender summary", async () => {
  const emis = await ministryEmisCsv(ctx(), makeDb());
  assert.match(emis.csv, /EMIS ENROLMENT RETURN/);
  assert.match(emis.csv, /Demo School/);
  assert.match(emis.csv, /SUMMARY,male 0,female 1,total 1/);
  assert.match(emis.csv, /254700111222/);
});

test("permissions and tenant scope hold on exports", async () => {
  await assert.rejects(classListCsv(ctx(["finance.invoices.view"]), makeDb(), { classGroupId: "cg-1" }), ForbiddenError);
  await assert.rejects(
    feeStatementCsv(
      ctx(),
      { ...makeDb(), findLearnerById: async () => ({ id: "learner-1", tenantId: "t2", admissionNumber: "ADM/9", firstName: "A", lastName: "B" }) },
      { learnerId: "learner-1" },
    ),
    NotFoundError,
  );
});
