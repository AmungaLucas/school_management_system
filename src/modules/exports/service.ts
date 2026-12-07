/**
 * SchoolManSys - CSV exports (audit Ch.5 §5.5): class lists, fee statements
 * and the ministry paperwork Kenyan schools file (EMIS-style enrolment
 * return, KNEC-style candidate list). All builders are pure string[][] → CSV
 * functions (unit tested for escaping); the service layer does the tenant-
 * scoped queries and permission checks.
 */
import { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { ForbiddenError, NotFoundError } from "../../lib/tenancy/errors.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";

export interface ExportDb {
  findClassGroup(tenantId: string, classGroupId: string): Promise<{ id: string; name: string; academicYearId: string } | null>;
  listEnrolmentsForClass(tenantId: string, classGroupId: string): Promise<Array<{ learnerId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; gender?: string | null; dateOfBirth?: Date | null; enrolmentDate: Date; status: string }>>;
  findLearnerById(id: string): Promise<{ id: string; tenantId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; gender?: string | null } | null>;
  listInvoicesForLearner(tenantId: string, learnerId: string): Promise<Array<{ invoiceNumber: string; termName: string; issueDate: Date; dueDate: Date; totalAmount: number; amountPaid: number; status: string }>>;
  listPaymentsForLearner(tenantId: string, learnerId: string): Promise<Array<{ reference: string; amount: number; status: string; method: string; paidAt: Date | null }>>;
  listEnrolmentsForSchool(tenantId: string, schoolId: string): Promise<Array<{ admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; gender?: string | null; dateOfBirth?: Date | null; levelName?: string | null; className?: string | null; status: string; guardianPhone?: string | null }>>;
  findSchoolById(tenantId: string, schoolId: string): Promise<{ id: string; name: string; moeRegistrationNumber?: string | null; county?: string | null } | null>;
}

/** RFC-4180 CSV: quote fields containing comma/quote/newline, escape quotes. */
export function toCsv(rows: Array<Array<string | number | null | undefined>>): string {
  return rows
    .map((row) =>
      row
        .map((cell) => {
          const value = cell === null || cell === undefined ? "" : String(cell);
          return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
        })
        .join(","),
    )
    .join("\r\n") + "\r\n";
}

const val = (s: string | number | null | undefined): string => (s === null || s === undefined ? "" : String(s));
const fullName = (r: { firstName: string; middleName?: string | null; lastName: string }): string =>
  [r.firstName, r.middleName, r.lastName].filter(Boolean).join(" ");

/** Class list CSV (perm learners.view). */
export async function classListCsv(
  ctx: TenantContext,
  db: ExportDb,
  input: { classGroupId: string },
): Promise<{ csv: string; filename: string; rowCount: number }> {
  requirePermission(ctx, "learners.view");
  const group = await db.findClassGroup(ctx.tenantId, input.classGroupId);
  if (!group) throw new NotFoundError("Class group");
  const enrolments = await db.listEnrolmentsForClass(ctx.tenantId, input.classGroupId);
  const rows: Array<Array<string | number | null>> = [
    ["#", "Admission Number", "Full Name", "Gender", "Date of Birth", "Enrolment Date", "Status"],
  ];
  enrolments.forEach((e, i) =>
    rows.push([
      i + 1,
      e.admissionNumber,
      fullName(e),
      val(e.gender),
      e.dateOfBirth ? e.dateOfBirth.toISOString().slice(0, 10) : "",
      e.enrolmentDate.toISOString().slice(0, 10),
      e.status,
    ]),
  );
  return {
    csv: toCsv(rows),
    filename: `class-list-${group.name.replace(/[^\w-]+/g, "-")}.csv`,
    rowCount: enrolments.length,
  };
}

/** Fee statement CSV for one learner (perm finance.invoices.view). */
export async function feeStatementCsv(
  ctx: TenantContext,
  db: ExportDb,
  input: { learnerId: string },
): Promise<{ csv: string; filename: string; rowCount: number }> {
  requirePermission(ctx, "finance.invoices.view");
  const learner = await db.findLearnerById(input.learnerId);
  if (!learner || learner.tenantId !== ctx.tenantId) throw new NotFoundError("Learner");
  const [invoices, payments] = await Promise.all([
    db.listInvoicesForLearner(ctx.tenantId, input.learnerId),
    db.listPaymentsForLearner(ctx.tenantId, input.learnerId),
  ]);
  const rows: Array<Array<string | number | null>> = [
    [`Fee statement - ${fullName(learner)} (${learner.admissionNumber})`],
    [],
    ["Type", "Reference", "Term", "Date", "Amount (KES)", "Status"],
  ];
  for (const inv of invoices) {
    rows.push(["INVOICE", inv.invoiceNumber, inv.termName, inv.issueDate.toISOString().slice(0, 10), inv.totalAmount, inv.status]);
    rows.push(["PAID", inv.invoiceNumber, inv.termName, inv.dueDate.toISOString().slice(0, 10), inv.amountPaid, `amount paid on invoice`]);
  }
  for (const p of payments) {
    rows.push(["PAYMENT", p.reference, "", p.paidAt ? p.paidAt.toISOString().slice(0, 10) : "", p.amount, p.status]);
  }
  const totalBilled = invoices.reduce((s, i) => s + i.totalAmount, 0);
  const totalPaid = payments.filter((p) => p.status === "CONFIRMED").reduce((s, p) => s + p.amount, 0);
  rows.push([]);
  rows.push(["TOTALS", "", "", "", `billed ${totalBilled} - paid ${totalPaid} - balance ${Math.max(0, totalBilled - totalPaid)}`, ""]);
  return {
    csv: toCsv(rows),
    filename: `fee-statement-${learner.admissionNumber.replace(/[^\w-]+/g, "-")}.csv`,
    rowCount: invoices.length + payments.length,
  };
}

/**
 * EMIS-style enrolment return: school header + one row per learner with
 * level/class/gender splits the ministry form expects (perm learners.view).
 */
export async function ministryEmisCsv(
  ctx: TenantContext,
  db: ExportDb,
): Promise<{ csv: string; filename: string; rowCount: number }> {
  requirePermission(ctx, "learners.view");
  const school = await db.findSchoolById(ctx.tenantId, ctx.schoolId);
  if (!school) throw new NotFoundError("School");
  const enrolments = await db.listEnrolmentsForSchool(ctx.tenantId, ctx.schoolId);
  const rows: Array<Array<string | number | null>> = [
    ["EMIS ENROLMENT RETURN"],
    ["School", school.name],
    ["MoE Registration No.", val(school.moeRegistrationNumber)],
    ["County", val(school.county)],
    ["Generated", new Date().toISOString().slice(0, 10)],
    ["Total learners", enrolments.length],
    [],
    ["#", "Admission No.", "Full Name", "Gender", "Date of Birth", "Level", "Class", "Status", "Guardian Phone"],
  ];
  enrolments.forEach((e, i) =>
    rows.push([i + 1, e.admissionNumber, fullName(e), val(e.gender), e.dateOfBirth ? e.dateOfBirth.toISOString().slice(0, 10) : "", val(e.levelName), val(e.className), e.status, val(e.guardianPhone)]),
  );
  const male = enrolments.filter((e) => e.gender === "MALE").length;
  const female = enrolments.filter((e) => e.gender === "FEMALE").length;
  rows.push([]);
  rows.push(["SUMMARY", `male ${male}`, `female ${female}`, `total ${enrolments.length}`]);
  return { csv: toCsv(rows), filename: `emis-enrolment-${new Date().toISOString().slice(0, 10)}.csv`, rowCount: enrolments.length };
}

/** KNEC-style candidate list: per-learner names, birth certs and levels. */
export async function ministryKnecCsv(
  ctx: TenantContext,
  db: ExportDb,
): Promise<{ csv: string; filename: string; rowCount: number }> {
  requirePermission(ctx, "learners.view");
  const school = await db.findSchoolById(ctx.tenantId, ctx.schoolId);
  if (!school) throw new NotFoundError("School");
  const enrolments = await db.listEnrolmentsForSchool(ctx.tenantId, ctx.schoolId);
  const rows: Array<Array<string | number | null>> = [
    ["KNEC CANDIDATE LIST (TEMPLATE)"],
    ["School", school.name],
    ["MoE Registration No.", val(school.moeRegistrationNumber)],
    [],
    ["#", "Index No.", "Full Name", "Gender", "Date of Birth", "Level", "Status"],
  ];
  enrolments.forEach((e, i) =>
    rows.push([i + 1, `${val(school.moeRegistrationNumber) || "SCHOOL"}-${String(i + 1).padStart(3, "0")}`, fullName(e), val(e.gender), e.dateOfBirth ? e.dateOfBirth.toISOString().slice(0, 10) : "", val(e.levelName), e.status]),
  );
  return { csv: toCsv(rows), filename: `knec-candidates-${new Date().toISOString().slice(0, 10)}.csv`, rowCount: enrolments.length };
}

export { ForbiddenError };
