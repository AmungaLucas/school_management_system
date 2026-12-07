/**
 * SchoolManSys - parent portal (audit Ch.5 §5.4): read-only views that make
 * parent invitations useful. Unlike staff services these functions take NO
 * TenantContext: a parent's authority is the GuardianLink (Guardian.userId ←
 * session user), and every query is scoped to links the guardian actually
 * holds, so a guardian can only ever see their own children. Screens call
 * these loaders directly (server components); there is no write surface.
 */
import { ForbiddenError, NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";

export interface PortalDb {
  findGuardiansByUserId(userId: string): Promise<Array<{ id: string; tenantId: string; schoolId: string; firstName: string; lastName: string; phoneNumber: string }>>;
  findGuardianLink(tenantId: string, guardianId: string, learnerId: string): Promise<{ id: string } | null>;
  listLearnersForGuardian(tenantId: string, guardianId: string): Promise<Array<{ id: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; status: string; classGroupName?: string | null }>>;
  listInvoicesForLearner(tenantId: string, learnerId: string): Promise<Array<{ id: string; invoiceNumber: string; termName: string; totalAmount: number; amountPaid: number; status: string; dueDate: Date }>>;
  listPaymentsForLearner(tenantId: string, learnerId: string): Promise<Array<{ id: string; reference: string; amount: number; status: string; method: string; paidAt: Date | null }>>;
  listAttendanceForLearner(tenantId: string, learnerId: string, take: number): Promise<Array<{ id: string; sessionDate: Date; status: string; remarks?: string | null }>>;
  /** Results summary per area for the term (assessment seam). */
  listRecordsForLearnerTerm(tenantId: string, learnerId: string, termId: string): Promise<Array<{ learningAreaName: string; periodName: string; score: number | null; grade?: string | null }>>;
  findTermById(id: string): Promise<{ id: string; tenantId: string; name: string; code: string } | null>;
  listTermsForSchoolYear(tenantId: string, academicYearId: string): Promise<Array<{ id: string; name: string; code: string; isCurrent: boolean }>>;
  listGradingBandsForLearner(tenantId: string, learnerId: string): Promise<Array<{ code: string; label: string; minScore: number; maxScore: number; sortOrder: number }>>;
  writeAudit(entry: { tenantId: string; actorUserId?: string | null; action: string; entityType: string; entityId?: string; afterData?: unknown }): Promise<void>;
}

export interface GuardianChild {
  id: string;
  admissionNumber: string;
  name: string;
  status: string;
  classGroupName?: string | null;
}

/** The guardian's children (every school the guardian is linked in). */
export async function listChildrenForGuardian(db: PortalDb, userId: string): Promise<GuardianChild[]> {
  if (!userId) throw new ForbiddenError();
  const guardians = await db.findGuardiansByUserId(userId);
  const out: GuardianChild[] = [];
  for (const g of guardians) {
    const learners = await db.listLearnersForGuardian(g.tenantId, g.id);
    for (const l of learners) {
      out.push({
        id: l.id,
        admissionNumber: l.admissionNumber,
        name: [l.firstName, l.middleName, l.lastName].filter(Boolean).join(" "),
        status: l.status,
        classGroupName: l.classGroupName ?? null,
      });
    }
  }
  return out;
}

/** Assert the guardian (by user id) is linked to the learner; throws otherwise. */
async function assertGuardianOfLearner(db: PortalDb, userId: string, learnerId: string): Promise<{ guardianId: string; tenantId: string }> {
  const guardians = await db.findGuardiansByUserId(userId);
  for (const g of guardians) {
    const link = await db.findGuardianLink(g.tenantId, g.id, learnerId);
    if (link) return { guardianId: g.id, tenantId: g.tenantId };
  }
  throw new NotFoundError("Learner (not linked to this guardian account)");
}

export interface ChildFeeSummary {
  learnerId: string;
  invoices: Array<{ invoiceNumber: string; termName: string; totalAmount: number; amountPaid: number; balance: number; status: string; dueDate: string }>;
  totalBilled: number;
  totalPaid: number;
  totalBalance: number;
  payments: Array<{ reference: string; amount: number; status: string; method: string; paidAt: string | null }>;
}

/** Read-only fee statement for one of the guardian's children. */
export async function childFeeSummary(db: PortalDb, userId: string, learnerId: string): Promise<ChildFeeSummary> {
  const { tenantId } = await assertGuardianOfLearner(db, userId, learnerId);
  const invoices = await db.listInvoicesForLearner(tenantId, learnerId);
  const payments = await db.listPaymentsForLearner(tenantId, learnerId);
  const invoiceViews = invoices.map((i) => {
    const balance = Math.max(0, i.totalAmount - i.amountPaid);
    return {
      invoiceNumber: i.invoiceNumber,
      termName: i.termName,
      totalAmount: i.totalAmount,
      amountPaid: i.amountPaid,
      balance,
      status: i.status,
      dueDate: i.dueDate.toISOString().slice(0, 10),
    };
  });
  return {
    learnerId,
    invoices: invoiceViews,
    totalBilled: invoiceViews.reduce((s, i) => s + i.totalAmount, 0),
    totalPaid: payments.filter((p) => p.status === "CONFIRMED").reduce((s, p) => s + p.amount, 0),
    totalBalance: invoiceViews.reduce((s, i) => s + i.balance, 0),
    payments: payments.map((p) => ({
      reference: p.reference,
      amount: p.amount,
      status: p.status,
      method: p.method,
      paidAt: p.paidAt ? p.paidAt.toISOString() : null,
    })),
  };
}

export interface ChildAttendanceSummary {
  learnerId: string;
  days: Array<{ date: string; status: string; remarks?: string | null }>;
  present: number;
  absent: number;
  late: number;
  other: number;
}

/** Read-only attendance history (most recent first, capped). */
export async function childAttendanceSummary(db: PortalDb, userId: string, learnerId: string, take = 60): Promise<ChildAttendanceSummary> {
  const { tenantId } = await assertGuardianOfLearner(db, userId, learnerId);
  const rows = await db.listAttendanceForLearner(tenantId, learnerId, take);
  const counts = { present: 0, absent: 0, late: 0, other: 0 };
  for (const r of rows) {
    const s = r.status.toLowerCase();
    if (s === "present") counts.present++;
    else if (s === "absent") counts.absent++;
    else if (s === "late") counts.late++;
    else counts.other++;
  }
  return {
    learnerId,
    days: rows.map((r) => ({ date: r.sessionDate.toISOString().slice(0, 10), status: r.status, remarks: r.remarks ?? null })),
    ...counts,
  };
}

export interface ChildResultsSummary {
  learnerId: string;
  term: { id: string; name: string; code: string };
  bands: Array<{ label: string }>;
  areas: Array<{ learningAreaName: string; scores: Array<{ periodName: string; score: number | null; band: string | null }>; average: number | null; band: string | null }>;
  overallAverage: number | null;
}

/**
 * Read-only results for the guardian's child in one term. Reuses the same
 * band mapping logic shape as the staff report card (labels only, no ranks).
 */
export async function childResultsSummary(db: PortalDb, userId: string, learnerId: string, termId: string): Promise<ChildResultsSummary> {
  const { tenantId } = await assertGuardianOfLearner(db, userId, learnerId);
  const term = await db.findTermById(termId);
  if (!term || term.tenantId !== tenantId) throw new NotFoundError("Term");
  const [records, bands] = await Promise.all([
    db.listRecordsForLearnerTerm(tenantId, learnerId, termId),
    db.listGradingBandsForLearner(tenantId, learnerId),
  ]);
  const bandLabel = (score: number | null): string | null => {
    if (score === null) return null;
    const hit = bands.find((b) => score >= b.minScore && score <= b.maxScore);
    return hit ? hit.label : null;
  };
  const byArea = new Map<string, ChildResultsSummary["areas"][number]>();
  for (const r of records) {
    let line = byArea.get(r.learningAreaName);
    if (!line) {
      line = { learningAreaName: r.learningAreaName, scores: [], average: null, band: null };
      byArea.set(r.learningAreaName, line);
    }
    line.scores.push({ periodName: r.periodName, score: r.score, band: bandLabel(r.score) });
  }
  let sum = 0;
  let count = 0;
  for (const line of byArea.values()) {
    const scored = line.scores.filter((s) => s.score !== null) as Array<{ periodName: string; score: number; band: string | null }>;
    if (scored.length > 0) {
      line.average = Math.round((scored.reduce((s, x) => s + x.score, 0) / scored.length) * 100) / 100;
      line.band = bandLabel(line.average);
      sum += line.average;
      count++;
    }
  }
  return {
    learnerId,
    term: { id: term.id, name: term.name, code: term.code },
    bands: bands.map((b) => ({ label: b.label })),
    areas: [...byArea.values()],
    overallAverage: count > 0 ? Math.round((sum / count) * 100) / 100 : null,
  };
}

/** Terms the parent can pick from (the child's school year's terms). */
export async function listParentTerms(db: PortalDb, userId: string, learnerId: string, academicYearId: string) {
  const { tenantId } = await assertGuardianOfLearner(db, userId, learnerId);
  return db.listTermsForSchoolYear(tenantId, academicYearId);
}

export { ValidationError };
