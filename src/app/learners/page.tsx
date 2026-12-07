/**
 * /learners — LearnersListScreen loader (reference server page).
 * The app repository provides src/lib/prisma.ts (new PrismaClient()); the
 * tenant context comes from middleware via with-tenant glue.
 */
import { getTenantContext } from "../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../adapters/prisma-adapter.ts";
import { prisma } from "../../lib/prisma.ts";
import { listLearners } from "../../modules/learners/service.ts";
import { LearnersListScreen, type LearnerListRow } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Ns = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

export default async function LearnersPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;
  const page = Math.max(1, Number(sp.page ?? "1") || 1);
  const result = await listLearners(ctx, adapter, {
    status: sp.status || undefined,
    classGroupId: sp.classGroupId || undefined,
    search: sp.search || undefined,
    page,
    pageSize: 20,
  });
  const classes = await adapter.listClassGroups(ctx.tenantId);
  const classNames = new Map(classes.map((c) => [c.id, c.name]));
  const rows: LearnerListRow[] = result.rows.map((r: Record<string, unknown>) => ({
    id: S(r.id),
    admissionNumber: S(r.admissionNumber),
    firstName: S(r.firstName),
    middleName: Ns(r.middleName),
    lastName: S(r.lastName),
    status: S(r.status),
    classGroupName: r.classGroupId ? classNames.get(S(r.classGroupId)) ?? null : null,
    admissionDate: Ns(r.admissionDate),
  }));
  return (
    <LearnersListScreen
      rows={rows}
      total={result.total}
      page={result.page}
      pageSize={result.pageSize}
      filters={{ status: sp.status, classGroupId: sp.classGroupId, search: sp.search }}
      classes={classes.map((c) => ({ id: c.id, name: c.name }))}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
