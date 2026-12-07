/** /finance/fees/assignments — FeeAssignmentScreen loader (reference page). */
import { getTenantContext } from "../../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../../lib/prisma.ts";
import { listLearners } from "../../../../modules/learners/service.ts";
import { listAssignments, listStructures } from "../../../../modules/fees/service.ts";
import { FeeAssignmentScreen, type AssignmentRowInfo, type StructurePickOption } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Nnum = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

export default async function FeeAssignmentsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;
  const search = sp.search ?? "";
  const learnerId = sp.learnerId ?? "";
  const structureId = sp.structureId ?? "";

  const terms = (await adapter.listTerms(ctx.tenantId));
  const termNames = new Map(terms.map((t) => [t.id, t.name]));

  const learnerRows = search
    ? (await listLearners(ctx, adapter, { search, page: 1, pageSize: 20 })).rows
    : [];
  const learners = learnerRows.map((r: Record<string, unknown>) => ({
    id: S(r.id), admissionNumber: S(r.admissionNumber),
    fullName: [r.firstName, r.lastName].filter(Boolean).join(" "),
  }));

  const assignmentRows = learnerId
    ? (await listAssignments(ctx, adapter, { learnerId, status: "ACTIVE", page: 1, pageSize: 50 })).rows
    : [];
  const assignments: AssignmentRowInfo[] = [];
  for (const r of assignmentRows as Record<string, unknown>[]) {
    const structure = await adapter.findStructureById(S(r.feeStructureId));
    assignments.push({
      id: S(r.id),
      learnerName: learners.find((l) => l.id === learnerId)?.fullName ?? learnerId,
      structureName: structure?.name ?? S(r.feeStructureId),
      termName: termNames.get(S(r.termId)) ?? S(r.termId),
      customAmountOverride: Nnum(r.customAmountOverride),
      status: S(r.status),
      assignedAt: r.assignedAt instanceof Date ? r.assignedAt.toISOString() : S(r.assignedAt),
      startDate: Ns(r.startDate),
    });
  }

  const structureRows = (await listStructures(ctx, adapter, { page: 1, pageSize: 50 })).rows;
  const structures: StructurePickOption[] = [];
  for (const r of structureRows as Record<string, unknown>[]) {
    const isSelected = S(r.id) === structureId;
    const items = isSelected
      ? (await adapter.listItemsForStructure(ctx.tenantId, S(r.id))).map((i) => ({ name: i.name, amount: Number(i.amount) }))
      : [];
    structures.push({
      id: S(r.id), name: S(r.name),
      termName: termNames.get(S(r.termId)) ?? S(r.termId),
      classGroupName: r.classGroupId ? null : null,
      totalAmount: Number(r.totalAmount) || 0,
      items,
    });
  }

  return (
    <FeeAssignmentScreen
      search={search}
      learners={learners}
      selectedLearnerId={learnerId || undefined}
      assignments={assignments}
      structures={structures}
      draft={{
        structureId: structureId || undefined,
        overrideOn: sp.overrideOn === "on",
        overrideAmount: sp.overrideAmount ? Number(sp.overrideAmount) : undefined,
        startDate: sp.startDate,
        endDate: sp.endDate,
      }}
      conflict={sp.conflict ?? null}
      perms={ctx.permissions}
    />
  );
}

function Ns(v: unknown): string | null {
  return v === null || v === undefined || v === "" ? null : String(v);
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
