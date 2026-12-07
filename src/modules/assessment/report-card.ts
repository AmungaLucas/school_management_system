/**
 * SchoolManSys - term report cards and the school grading scale (audit
 * Ch.5 §5.3). Builds on the stored assessment marks: one card per learner per
 * term aggregates every recorded learning area across the term's assessment
 * periods, maps each score to a configurable GradingBand (CBE-style
 * performance levels, seeded by prisma/seed.ts) and returns a print-ready
 * structure for the /assessment/reports screen.
 */
import { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";

export interface GradingBandRow {
  id: string;
  tenantId: string;
  schoolId: string;
  code: string;
  label: string;
  minScore: number;
  maxScore: number;
  sortOrder: number;
}

export interface ReportRecordRow {
  learningAreaId: string;
  learningAreaName: string;
  assessmentPeriodId: string;
  periodName: string;
  score: number | null;
  grade?: string | null;
  remarks?: string | null;
  recordedAt: Date;
}

export interface ReportCardDb {
  findLearnerById(id: string): Promise<{ id: string; tenantId: string; schoolId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; status: string } | null>;
  findTermById(id: string): Promise<{ id: string; tenantId: string; name: string; code: string; academicYearId: string } | null>;
  /** Every mark the learner has in this term (joined with area + period names). */
  listRecordsForLearnerTerm(tenantId: string, learnerId: string, termId: string): Promise<ReportRecordRow[]>;
  listGradingBands(tenantId: string, schoolId: string): Promise<GradingBandRow[]>;
  /** Replace the school's whole band set (validated upstream). */
  replaceGradingBands(tenantId: string, schoolId: string, bands: Array<Omit<GradingBandRow, "id" | "tenantId" | "schoolId">>): Promise<void>;
  writeAudit(entry: { tenantId: string; actorUserId?: string | null; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown; ipAddress?: string; userAgent?: string }): Promise<void>;
}

export interface ReportAreaLine {
  learningAreaId: string;
  learningAreaName: string;
  scores: Array<{ periodName: string; score: number | null; band: string | null }>;
  average: number | null;
  band: string | null;
  remarks: string | null;
}

export interface TermReportCard {
  learner: { id: string; admissionNumber: string; name: string; status: string };
  term: { id: string; name: string; code: string };
  areas: ReportAreaLine[];
  overallAverage: number | null;
  overallBand: string | null;
  gradedAreas: number;
  unrecordedAreas: number;
}

function bandForScore(bands: GradingBandRow[], score: number | null): string | null {
  if (score === null) return null;
  const hit = bands.find((b) => score >= b.minScore && score <= b.maxScore);
  return hit ? hit.label : null;
}

/** Staff/parent-view action: aggregate one learner's term report card. */
export async function termReportCard(
  ctx: TenantContext,
  db: ReportCardDb,
  input: { learnerId: string; termId: string },
): Promise<TermReportCard> {
  requirePermission(ctx, "assessment.reports.view");
  if (!input.learnerId || !input.termId) {
    throw new ValidationError([
      { field: "learnerId", message: "learnerId is required" },
      { field: "termId", message: "termId is required" },
    ]);
  }
  const learner = await db.findLearnerById(input.learnerId);
  if (!learner || learner.tenantId !== ctx.tenantId) throw new NotFoundError("Learner");
  const term = await db.findTermById(input.termId);
  if (!term || term.tenantId !== ctx.tenantId) throw new NotFoundError("Term");

  const [records, bands] = await Promise.all([
    db.listRecordsForLearnerTerm(ctx.tenantId, input.learnerId, input.termId),
    db.listGradingBands(ctx.tenantId, ctx.schoolId),
  ]);
  if (bands.length === 0) {
    throw new NotFoundError("Grading scale for this school (set one with setGradingBands)");
  }
  const sortedBands = [...bands].sort((a, b) => a.sortOrder - b.sortOrder);

  // Group by learning area, preserving the period order the rows arrive in.
  const byArea = new Map<string, ReportAreaLine>();
  const periodOrder: string[] = [];
  for (const r of records) {
    if (!periodOrder.includes(r.periodName)) periodOrder.push(r.periodName);
    let line = byArea.get(r.learningAreaId);
    if (!line) {
      line = {
        learningAreaId: r.learningAreaId,
        learningAreaName: r.learningAreaName,
        scores: [],
        average: null,
        band: null,
        remarks: r.remarks ?? null,
      };
      byArea.set(r.learningAreaId, line);
    }
    line.scores.push({ periodName: r.periodName, score: r.score, band: bandForScore(sortedBands, r.score) });
    if (r.remarks && !line.remarks) line.remarks = r.remarks;
  }

  const areas: ReportAreaLine[] = [];
  let overallSum = 0;
  let overallCount = 0;
  let unrecordedAreas = 0;
  for (const line of byArea.values()) {
    const scored = line.scores.filter((s) => s.score !== null) as Array<{ periodName: string; score: number; band: string | null }>;
    // Re-order scores to the period order observed.
    line.scores.sort((a, b) => periodOrder.indexOf(a.periodName) - periodOrder.indexOf(b.periodName));
    if (scored.length > 0) {
      const avg = scored.reduce((sum, s) => sum + s.score, 0) / scored.length;
      line.average = Math.round(avg * 100) / 100;
      line.band = bandForScore(sortedBands, line.average);
      overallSum += line.average;
      overallCount++;
    } else {
      unrecordedAreas++;
    }
    areas.push(line);
  }

  return {
    learner: {
      id: learner.id,
      admissionNumber: learner.admissionNumber,
      name: [learner.firstName, learner.middleName, learner.lastName].filter(Boolean).join(" "),
      status: learner.status,
    },
    term: { id: term.id, name: term.name, code: term.code },
    areas,
    overallAverage: overallCount > 0 ? Math.round((overallSum / overallCount) * 100) / 100 : null,
    overallBand: overallCount > 0 ? bandForScore(sortedBands, overallSum / overallCount) : null,
    gradedAreas: overallCount,
    unrecordedAreas,
  };
}

export interface GradingBandInput {
  code: string;
  label: string;
  minScore: number;
  maxScore: number;
  sortOrder: number;
}

/**
 * Replace the school's grading scale wholesale (perm assessment.reports.view +
 * manage via the finance-style manage guard is deliberately NOT used - the
 * scale is an academic-output setting, so permission is assessment.periods.manage).
 */
export async function setGradingBands(
  ctx: TenantContext,
  db: ReportCardDb,
  bands: GradingBandInput[],
): Promise<{ replaced: number }> {
  requirePermission(ctx, "assessment.periods.manage");
  const errors: Array<{ field: string; message: string }> = [];
  const seenCodes = new Set<string>();
  bands.forEach((b, i) => {
    if (!/^[A-Z0-9_]{2,32}$/.test(b.code)) errors.push({ field: `bands.${i}.code`, message: "Band code must be A-Z, 0-9 or _ (2-32 chars)" });
    if (seenCodes.has(b.code)) errors.push({ field: `bands.${i}.code`, message: `Duplicate band code ${b.code}` });
    seenCodes.add(b.code);
    if (!b.label || b.label.length > 60) errors.push({ field: `bands.${i}.label`, message: "Band label is required (max 60 chars)" });
    if (!Number.isFinite(b.minScore) || !Number.isFinite(b.maxScore) || b.minScore < 0 || b.maxScore > 100 || b.minScore > b.maxScore) {
      errors.push({ field: `bands.${i}.minScore`, message: "Band range must satisfy 0 ≤ min ≤ max ≤ 100" });
    }
    if (!Number.isInteger(b.sortOrder) || b.sortOrder < 0) errors.push({ field: `bands.${i}.sortOrder`, message: "sortOrder must be a non-negative integer" });
  });
  if (bands.length === 0) errors.push({ field: "bands", message: "At least one band is required" });
  if (errors.length > 0) throw new ValidationError(errors);

  await db.replaceGradingBands(ctx.tenantId, ctx.schoolId, bands.map((b) => ({ ...b })));
  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "assessment.grading_bands_set",
    entityType: "GradingBand",
    afterData: { count: bands.length, codes: bands.map((b) => b.code) },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });
  return { replaced: bands.length };
}
