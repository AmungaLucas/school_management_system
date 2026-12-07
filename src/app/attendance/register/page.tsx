/** /attendance/register — RegisterTakingScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { listLearners } from "../../../modules/learners/service.ts";
import { classAttendanceReport } from "../../../modules/attendance/service.ts";
import { RegisterTakingScreen, defaultMarks, type AttendanceMark, type ClassReport, type RollLearner, type SessionHeader } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export default async function RegisterPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;
  const classes = await adapter.listClassGroups(ctx.tenantId);
  const classId = sp.classGroupId ?? classes[0]?.id ?? "";
  const cls = classes.find((c) => c.id === classId);
  const date = sp.date ?? new Date().toISOString().slice(0, 10);

  const sessionRow = classId
    ? await adapter.findSessionByClassAndDate(ctx.tenantId, classId, new Date(date))
    : null;
  const session: SessionHeader | null = sessionRow
    ? {
        id: S(sessionRow.id),
        className: cls?.name ?? "",
        sessionDate: sessionRow.sessionDate instanceof Date
          ? sessionRow.sessionDate.toISOString().slice(0, 10)
          : S(sessionRow.sessionDate),
        status: S(sessionRow.status),
        note: "note" in sessionRow && sessionRow.note ? String(sessionRow.note) : null,
      }
    : null;

  const enrolled = classId ? await adapter.listEnrolledLearnerIds(ctx.tenantId, classId) : [];
  const enrolledIds = new Set(enrolled.map((e: string | { learnerId: string }) => (typeof e === "string" ? e : e.learnerId)));
  const roster = await listLearners(ctx, adapter, { status: "ACTIVE", page: 1, pageSize: 100 });
  const learners: RollLearner[] = roster.rows
    .filter((r: Record<string, unknown>) => enrolledIds.has(S(r.id)))
    .map((r: Record<string, unknown>) => ({
      id: S(r.id),
      admissionNumber: S(r.admissionNumber),
      fullName: [r.firstName, r.lastName].filter(Boolean).join(" "),
    }));

  // Fresh register → everyone PRESENT; an existing session loads its records
  // through listRecordsForSession (port added with the UI wave).
  const marks: Record<string, AttendanceMark> = session
    ? Object.fromEntries(
        (await adapter.listRecordsForSession(ctx.tenantId, session.id)).map((r) => [
          S(r.learnerId),
          { learnerId: S(r.learnerId), status: S(r.status) as AttendanceMark["status"], reason: r.reason ? String(r.reason) : null },
        ]),
      )
    : defaultMarks(learners.map((l) => l.id));

  let report: ClassReport | undefined;
  try {
    const agg = await classAttendanceReport(ctx, adapter, { classGroupId: classId, dateFrom: new Date(date), dateTo: new Date(date) });
    const m = agg.marks as Record<string, number>;
    report = {
      present: m.present ?? 0, absent: m.absent ?? 0, late: m.late ?? 0, excused: m.excused ?? 0,
      rate: (Number(agg.attendanceRate) || 0) * 100,
    };
  } catch {
    report = undefined; // classAttendanceReport 404s when the class has no reportable data yet
  }

  return (
    <RegisterTakingScreen
      session={session}
      classLabel={cls?.name}
      learners={learners}
      marks={marks}
      perms={ctx.permissions}
      report={report}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
