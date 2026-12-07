/**
 * Register-taking screen — attendance CONTRACT (screen contract section).
 * Rows come from listEnrolledLearnerIds server-side (never a free-text learner
 * field). TEACHER seated view-only and PARENT report views are handled by
 * <Perm>: the buttons simply do not render without `attendance.sessions.take`.
 */
import { Badge, Button, Field, Page, Perm, Section, Table, formatDate } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export const ATTENDANCE_STATUSES = ["PRESENT", "ABSENT", "LATE", "EXCUSED"] as const;
export type AttendanceStatus = (typeof ATTENDANCE_STATUSES)[number];

export interface AttendanceMark { learnerId: string; status: AttendanceStatus; reason?: string | null }
export interface RollLearner { id: string; admissionNumber: string; fullName: string }
export interface SessionHeader { id: string; className: string; sessionDate: string; status: string; note?: string | null }
export interface ClassReport { present: number; absent: number; late: number; excused: number; rate: number }

export interface RegisterTakingProps {
  /** Null when no session exists for the class + date yet (create it first). */
  session: SessionHeader | null;
  classLabel?: string;
  learners: RollLearner[];
  marks: Record<string, AttendanceMark>;
  perms: Perms;
  report?: ClassReport;
}

/** A fresh register marks everyone PRESENT (contract: default PRESENT). */
export function defaultMarks(learnerIds: string[]): Record<string, AttendanceMark> {
  return Object.fromEntries(learnerIds.map((id) => [id, { learnerId: id, status: "PRESENT" as AttendanceStatus }]));
}

/** Complete is enabled only when marks cover the enrolled grid. */
export function canComplete(marks: Record<string, AttendanceMark>, learnerIds: string[]): boolean {
  return learnerIds.length > 0 && learnerIds.every((id) => ATTENDANCE_STATUSES.includes(marks[id]?.status as AttendanceStatus));
}

export function RegisterTakingScreen({ session, learners, marks, perms, report, classLabel }: RegisterTakingProps) {
  if (!session) {
    return (
      <Perm perms={perms} perm="attendance.sessions.take">
        <Page title={`Register — ${classLabel ?? "class"}`} subtitle="No session exists for this class + date yet">
          <Section title="Create the register"
            description="POST /api/attendance/sessions with classGroupId + sessionDate. A 409 means the register already exists for this day — open that session instead.">
            <Button kind="primary">Create register</Button>
          </Section>
        </Page>
      </Perm>
    );
  }
  const readOnly = session.status === "COMPLETED";
  const taking = !readOnly;
  return (
    <Page
      title={`Register — ${session.className}`}
      subtitle={`${formatDate(session.sessionDate)} · session ${session.id}`}
      actions={
        <>
          <Perm perms={perms} perm="attendance.sessions.take">
            <Button kind="ghost" disabled={session.status !== "PENDING"} title="POST /api/attendance/sessions/:id/start">
              Start session
            </Button>
            <Button disabled={session.status !== "IN_PROGRESS" || !canComplete(marks, learners.map((l) => l.id))}
              title={canComplete(marks, learners.map((l) => l.id)) ? "POST .../complete" : "Marks must cover every enrolled learner"}>
              Complete session
            </Button>
          </Perm>
          {!hasAnyPerm(perms, "attendance.sessions.take") && session.status !== "COMPLETED" ? (
            <span className="chip">Seated view — taking needs <code>attendance.sessions.take</code></span>
          ) : null}
        </>
      }
    >
      <Section title="Session" description={session.note ?? undefined}>
        <p><Badge status={session.status} /> {session.className} · {formatDate(session.sessionDate)}</p>
        {readOnly ? (
          <p className="warn">
            Session completed — the grid is read-only. Tap a cell to open the correction dialog; the reason field is mandatory (PATCH /api/attendance/records/:id).
          </p>
        ) : null}
      </Section>

      <Section title={`Roll call — ${learners.length} enrolled learners`}
        description="One row per learner with an ACTIVE enrolment in this class (listEnrolledLearnerIds).">
        <Table
          columns={["Learner", "Status", "Note (LATE / EXCUSED, ≤ 500 chars)"]}
          empty="No learners are enrolled in this class for the session date"
          rows={learners.map((l) => {
            const mark = marks[l.id];
            const status = mark?.status ?? "PRESENT";
            return [
              <span>{l.fullName} <span className="caption">({l.admissionNumber})</span></span>,
              readOnly ? (
                <Badge status={status} />
              ) : (
                <span className="status-btns">
                  {ATTENDANCE_STATUSES.map((s) => (
                    <span key={s} className={`status-btn${s === status ? ` on-${s.toLowerCase()}` : ""}`}>{s}</span>
                  ))}
                </span>
              ),
              status === "LATE" || status === "EXCUSED" ? (
                <input name={`reason.${l.id}`} maxLength={500} defaultValue={mark?.reason ?? ""} placeholder="Reason (mandatory in the dialog on completed sessions)" />
              ) : ("—"),
            ];
          })}
        />
        <p className="caption">Submit posts the full marks array once per register — never per mark (audit `attendance.register_taken`). 422 fieldErrors map back onto grid rows via marks[i].learnerId.</p>
      </Section>

      <Perm perms={perms} perm="attendance.records.update">
        {readOnly ? (
          <details className="dialog">
            <summary>Correct a record (PATCH /api/attendance/records/:id)</summary>
            <div className="form-grid">
              <Field label="Learner">
                <select name="recordLearnerId">
                  {learners.map((l) => <option key={l.id} value={l.id}>{l.fullName}</option>)}
                </select>
              </Field>
              <Field label="New status">
                <select name="recordStatus">
                  {ATTENDANCE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </Field>
              <Field label="Reason" required hint="Mandatory — the service answers 422 without it">
                <input name="recordReason" />
              </Field>
            </div>
            <Button kind="primary">Apply correction</Button>
          </details>
        ) : null}
      </Perm>

      {report ? (
        <Section title="Class report" description="GET /api/attendance/reports/classes/:classGroupId">
          <Table
            columns={["PRESENT", "ABSENT", "LATE", "EXCUSED", "Attendance rate"]}
            rows={[[report.present, report.absent, report.late, report.excused, `${report.rate.toFixed(1)}%`]]}
          />
          <p className="caption">EXCUSED is excluded from the denominator.</p>
        </Section>
      ) : null}
    </Page>
  );
}

function hasAnyPerm(perms: Perms, code: string): boolean {
  return perms instanceof Set ? perms.has(code) : (perms ?? []).includes(code);
}
