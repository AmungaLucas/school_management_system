/** /finance/fees/structures — FeeStructureBuilderScreen loader (reference page). */
import { getTenantContext } from "../../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../../lib/prisma.ts";
import { listStructures } from "../../../../modules/fees/service.ts";
import { FeeStructureBuilderScreen, type ItemRowInfo, type StructureRowInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Nnum = (v: unknown): number => (typeof v === "number" ? v : Number(v) || 0);

export default async function FeeStructuresPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;
  const terms = (await adapter.listTerms(ctx.tenantId)).map((t) => ({ id: t.id, name: t.name }));
  const classGroups = (await adapter.listClassGroups(ctx.tenantId)).map((c) => ({ id: c.id, name: c.name }));
  const termId = sp.termId ?? terms[0]?.id ?? "";
  const classGroupId = sp.classGroupId ?? classGroups[0]?.id ?? "";

  const result = termId && classGroupId
    ? await listStructures(ctx, adapter, { termId, classGroupId, page: 1, pageSize: 50 })
    : { rows: [] as Record<string, unknown>[], total: 0, page: 1, pageSize: 50 };
  const structures: StructureRowInfo[] = result.rows.map((r: Record<string, unknown>) => ({
    id: S(r.id), name: S(r.name),
    classGroupName: r.classGroupId ? classGroups.find((c) => c.id === S(r.classGroupId))?.name ?? null : null,
    totalAmount: Nnum(r.totalAmount),
    isActive: Boolean(r.isActive),
  }));

  const categories = (await adapter.listFeeCategories(ctx.tenantId)).map((c) => ({ id: c.id, name: c.name }));
  let selected: FeeStructureBuilderProps["selectedStructure"] = null;
  if (sp.structureId) {
    const s = await adapter.findStructureById(sp.structureId);
    if (s) {
      const items: ItemRowInfo[] = (await adapter.listItemsForStructure(ctx.tenantId, s.id)).map((i) => ({
        id: i.id, name: i.name, amount: Nnum(i.amount), feeCategoryId: i.feeCategoryId ?? null,
        isMandatory: Boolean(i.isMandatory), sortOrder: (i as unknown as { sortOrder?: number | null }).sortOrder ?? null,
      }));
      selected = { id: s.id, name: s.name, totalAmount: Nnum(s.totalAmount), items, categories };
    }
  }

  return (
    <FeeStructureBuilderScreen
      terms={terms}
      classGroups={classGroups}
      selectedTermId={termId}
      selectedClassGroupId={classGroupId}
      structures={structures}
      selectedStructure={selected}
      perms={ctx.permissions}
    />
  );
}

type FeeStructureBuilderProps = Parameters<typeof FeeStructureBuilderScreen>[0];

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
