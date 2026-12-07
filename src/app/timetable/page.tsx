/**
 * Timetable screens (audit Ch.5 §5.3 P2): the week grid staff can finally SEE,
 * on top of the timetable module that already models slots and validates
 * conflicts. Add-a-slot is a plain HTML form POST (no client JS); the route
 * answers with a redirect so the grid re-renders.
 */
import { getTenantContext } from "../../lib/tenancy/tenant-context.ts";
import { prismaAdapter } from "../../lib/api.ts";
import { prisma } from "../../lib/prisma.ts";
import { listTimetable } from "../../modules/school-structure/service.ts";
import { Page, Section, Table, hasPerm } from "../../ui/kit.tsx";
import { ForbiddenCard } from "../forbidden.tsx";

export const dynamic = "force-dynamic";

const DAYS = ["", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];

export default async function TimetablePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  if (!hasPerm(ctx.permissions, "school.settings.view")) return <ForbiddenCard what="the timetable" />;

  const sp = await searchParams;
  const [terms, classGroups, areas] = await Promise.all([
    prismaAdapter.listTerms(ctx.tenantId),
    prismaAdapter.listClassGroups(ctx.tenantId),
    prismaAdapter.listLearningAreas(ctx.tenantId),
  ]);
  const classGroupId = sp.classGroupId ?? classGroups[0]?.id ?? "";
  const termId = sp.termId ?? terms.find((t) => t.isCurrent)?.id ?? terms[0]?.id ?? "";
  const canManage = hasPerm(ctx.permissions, "school.timetable.manage");

  const slots = (classGroupId
    ? await listTimetable(ctx, prismaAdapter, { classGroupId, termId: termId || undefined })
    : []) as Array<{ id: string; dayOfWeek: number; startTime: string; endTime: string; learningAreaId: string; staffId?: string | null; classroom?: string | null }>;
  const staffRows = await prisma.staff.findMany({ where: { tenantId: ctx.tenantId }, select: { id: true, firstName: true, lastName: true } });
  const staffNameById = new Map(staffRows.map((st) => [st.id, `${st.firstName} ${st.lastName}`]));
  const areaNameById = new Map(areas.map((a) => [a.id, a.name]));
  const currentClass = classGroups.find((g) => g.id === classGroupId);
  const error = typeof sp.error === "string" ? sp.error : undefined;
  const saved = sp.saved === "1";

  return (
    <Page title="Timetable" subtitle="The weekly grid per class. Slot conflicts (class or teacher) are rejected by the service.">
      <Section title="Choose class">
        <form method="get">
          <label className="field-label" htmlFor="classGroupId">Class group</label>
          <select id="classGroupId" name="classGroupId" defaultValue={classGroupId}>
            {classGroups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <label className="field-label" htmlFor="termId">Term</label>
          <select id="termId" name="termId" defaultValue={termId}>
            {terms.map((t) => <option key={t.id} value={t.id}>{t.name}{t.isCurrent ? " (current)" : ""}</option>)}
          </select>
          <button className="btn btn-primary" type="submit">Show grid</button>
        </form>
      </Section>

      {error ? <Section title="Rejected"><p className="badge badge-red">{error}</p></Section> : null}
      {saved ? <Section title="Saved"><p className="badge badge-green">Timetable slot saved.</p></Section> : null}

      <Section title={`Week grid — ${currentClass?.name ?? "no class selected"}`}>
        <Table
          columns={["Day", "Time", "Learning area", "Teacher", "Room"]}
          empty="No slots for this class yet - add the first one below."
          rows={slots.map((s) => [
            DAYS[s.dayOfWeek] ?? `Day ${s.dayOfWeek}`,
            `${s.startTime}–${s.endTime}`,
            areaNameById.get(s.learningAreaId) ?? s.learningAreaId,
            s.staffId ? (staffNameById.get(s.staffId) ?? "—") : "—",
            s.classroom ?? "—",
          ])}
        />
      </Section>

      {canManage && classGroupId && termId ? (
        <Section title="Add a slot">
          <form method="post" action="/api/school/timetable" className="slot-form">
            <input type="hidden" name="termId" value={termId} />
            <input type="hidden" name="classGroupId" value={classGroupId} />
            <input type="hidden" name="__redirect" value={`/timetable?classGroupId=${classGroupId}&termId=${termId}`} />
            <label className="field-label" htmlFor="learningAreaId">Learning area</label>
            <select id="learningAreaId" name="learningAreaId" required>
              {areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            <label className="field-label" htmlFor="dayOfWeek">Day</label>
            <select id="dayOfWeek" name="dayOfWeek" required>
              {DAYS.slice(1).map((d, i) => <option key={d} value={i + 1}>{d}</option>)}
            </select>
            <label className="field-label" htmlFor="startTime">Start (HH:mm)</label>
            <input id="startTime" name="startTime" type="time" required />
            <label className="field-label" htmlFor="endTime">End (HH:mm)</label>
            <input id="endTime" name="endTime" type="time" required />
            <label className="field-label" htmlFor="classroom">Room (optional)</label>
            <input id="classroom" name="classroom" placeholder="e.g. Block B Room 4" />
            <button className="btn btn-primary" type="submit">Add slot</button>
          </form>
        </Section>
      ) : null}
    </Page>
  );
}
