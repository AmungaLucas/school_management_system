/** /assessment/marks — MarksEntryScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { listLearners } from "../../../modules/learners/service.ts";
import { learnerReport } from "../../../modules/assessment/service.ts";
import { MarksEntryScreen, cellKey, type AreaColumn, type CellRecord, type GridLearner, type PeriodOption } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Nnum = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

export default async function MarksPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;

  const periods: PeriodOption[] = (await adapter.listPeriods(ctx.tenantId)).map((p) => ({
    id: p.id, name: p.name, status: String(p.status),
  }));
  const periodId = sp.periodId ?? periods.find((p) => p.status === "OPEN")?.id ?? periods[0]?.id ?? "";
  const classGroups = (await adapter.listClassGroups(ctx.tenantId)).map((c) => ({ id: c.id, name: c.name }));
  const classGroupId = sp.classGroupId ?? classGroups[0]?.id ?? "";
  const areas: AreaColumn[] = (await adapter.listLearningAreas(ctx.tenantId)).map((a) => ({ id: a.id, code: a.code, name: a.name }));

  const learners: GridLearner[] = classGroupId
    ? (await listLearners(ctx, adapter, { status: "ACTIVE", classGroupId, page: 1, pageSize: 100 })).rows
        .map((r: Record<string, unknown>) => ({
          id: S(r.id),
          admissionNumber: S(r.admissionNumber),
          fullName: [r.firstName, r.lastName].filter(Boolean).join(" "),
        }))
    : [];

  const records: Record<string, CellRecord> = {};
  if (periodId && classGroupId) {
    for (const r of await adapter.listRecordsForClass({ tenantId: ctx.tenantId, classGroupId, periodId })) {
      records[cellKey(S(r.learnerId), S(r.learningAreaId))] = {
        score: Nnum(r.score),
        remarks: r.remarks ? String(r.remarks) : null,
      };
    }
  }

  let report: undefined | {
    learnerName: string;
    areas: Array<{ code: string; name: string; score: number | null; remarks?: string | null }>;
    totalScore: number;
    averageScore: number;
    recordedAreas: number;
  };
  if (sp.learnerId && periodId) {
    const rep = await learnerReport(ctx, adapter, { learnerId: sp.learnerId, periodId }) as Record<string, unknown>;
    report = {
      learnerName: learners.find((l) => l.id === sp.learnerId)?.fullName ?? S(sp.learnerId),
      areas: (rep.areas as Record<string, unknown>[]).map((a) => ({
        code: S(a.learningAreaCode), name: S(a.learningAreaName), score: Nnum(a.score), remarks: a.remarks ? String(a.remarks) : null,
      })),
      totalScore: Number(rep.totalScore),
      averageScore: Number(rep.averageScore),
      recordedAreas: Number(rep.recordedAreas),
    };
  }

  return (
    <MarksEntryScreen
      periods={periods}
      selectedPeriodId={periodId}
      classGroups={classGroups}
      selectedClassGroupId={classGroupId}
      areas={areas}
      learners={learners}
      records={records}
      perms={ctx.permissions}
      report={report}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
