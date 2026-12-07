/** /school/setup — SchoolSetupScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { SchoolSetupScreen, type AreaInfo, type ClassInfo, type LevelInfo, type SlotInfo, type TermInfo, type YearInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export default async function SchoolSetupPage() {
  const ctx = await getTenantContext();
  const years = await adapter.listAcademicYears(ctx.tenantId);
  const currentYear = years.find((y) => y.isCurrent) ?? years[0] ?? null;
  const year: YearInfo | null = currentYear
    ? {
        code: currentYear.code, name: currentYear.name,
        startDate: currentYear.startDate.toISOString().slice(0, 10),
        endDate: currentYear.endDate.toISOString().slice(0, 10),
        status: String(currentYear.status), isCurrent: Boolean(currentYear.isCurrent),
      }
    : null;
  const terms: TermInfo[] = (await adapter.listTerms(ctx.tenantId))
    .filter((t) => !currentYear || t.academicYearId === currentYear.id)
    .map((t) => ({
      id: t.id, code: t.code, name: t.name,
      startDate: t.startDate.toISOString().slice(0, 10),
      endDate: t.endDate.toISOString().slice(0, 10),
      status: String(t.status), isCurrent: Boolean(t.isCurrent),
    }));
  const levelRows = await adapter.listEducationLevels(ctx.tenantId);
  const levels: LevelInfo[] = levelRows.map((l) => ({ id: l.id, code: l.code, name: l.name, sequence: Number(l.sequence) }));
  const levelNames = new Map(levelRows.map((l) => [l.id, l.name]));
  const classes: ClassInfo[] = (await adapter.listClassGroups(ctx.tenantId)).map((c) => ({
    id: c.id, name: c.name, levelName: levelNames.get(c.educationLevelId) ?? "—",
    stream: c.stream ?? null, capacity: c.capacity ?? null,
  }));
  const areas: AreaInfo[] = (await adapter.listLearningAreas(ctx.tenantId)).map((a) => ({
    id: a.id, code: a.code, name: a.name,
    levelName: a.educationLevelId ? levelNames.get(a.educationLevelId) ?? null : null,
    isCore: Boolean(a.isCore),
  }));
  const slots: SlotInfo[] = (await adapter.listTimetableSlots({ tenantId: ctx.tenantId })).map((s) => {
    const extra = s as unknown as Record<string, unknown>;
    return {
      dayOfWeek: Number(s.dayOfWeek), startTime: String(s.startTime), endTime: String(s.endTime),
      areaName: S(extra.areaName ?? extra.learningAreaName ?? "—"),
      staffName: extra.staffName ? String(extra.staffName) : null,
      classroom: s.classroom ?? null,
      clash: Boolean(extra.clash),
    };
  });
  return (
    <SchoolSetupScreen
      year={year} terms={terms} levels={levels} classes={classes} areas={areas} slots={slots}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
