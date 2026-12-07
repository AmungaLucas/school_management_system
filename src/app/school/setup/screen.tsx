/**
 * School setup wizard + timetable builder — school-structure CONTRACT (screen
 * contract section). Steps gate on each other; each section renders only for
 * the permission code that manages it.
 */
import { Badge, Button, Page, Perm, Section, Table, formatDate } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export interface YearInfo { code: string; name: string; startDate: string; endDate: string; status: string; isCurrent: boolean }
export interface TermInfo { id: string; code: string; name: string; startDate: string; endDate: string; status: string; isCurrent: boolean }
export interface LevelInfo { id: string; code: string; name: string; sequence: number }
export interface ClassInfo { id: string; name: string; levelName: string; stream?: string | null; capacity?: number | null }
export interface AreaInfo { id: string; code: string; name: string; levelName?: string | null; isCore: boolean }
export interface SlotInfo { dayOfWeek: number; startTime: string; endTime: string; areaName: string; staffName?: string | null; classroom?: string | null; clash: boolean }

export interface SchoolSetupProps {
  year?: YearInfo | null;
  terms: TermInfo[];
  levels: LevelInfo[];
  classes: ClassInfo[];
  areas: AreaInfo[];
  slots: SlotInfo[];
  conflict?: string | null;
  perms: Perms;
}

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri"];

export function SchoolSetupScreen({ year, terms, levels, classes, areas, slots, conflict, perms }: SchoolSetupProps) {
  const times = [...new Set(slots.map((s) => s.startTime))].sort();
  return (
    <Page title="School setup" subtitle="Runs once per school onboarding — each step gates the next. Duplicate class names surface the 409 inline.">
      {conflict ? <p className="conflict">{conflict}</p> : null}

      <Perm perms={perms} perm="school.years.manage">
        <Section title="Step 1 · Academic year" description="Code hint 2026 · end must be after start.">
          <form className="form-grid" method="post" action="/api/school/years">
            <label className="field"><span className="field-label">Code <em className="req">*</em></span><input name="code" placeholder="2026" /></label>
            <label className="field"><span className="field-label">Name <em className="req">*</em></span><input name="name" placeholder="Academic Year 2026" /></label>
            <label className="field"><span className="field-label">Start <em className="req">*</em></span><input type="date" name="startDate" /></label>
            <label className="field"><span className="field-label">End <em className="req">*</em></span><input type="date" name="endDate" /></label>
            <div className="field"><button className="btn btn-primary" type="submit">Create year</button></div>
          </form>
          {year ? (
            <p><Badge status={year.isCurrent ? "ACTIVE" : year.status} /> {year.name} ({year.code}) · {formatDate(year.startDate)} → {formatDate(year.endDate)}</p>
          ) : null}
        </Section>

        <Section title="Step 2 · Terms" description="Dates clip to the year window; “Set current” clears the other flags in one transaction.">
          <Table
            columns={["Code", "Name", "Start", "End", "Status", ""]}
            empty="No terms yet"
            rows={terms.map((t) => [
              t.code, t.name, formatDate(t.startDate), formatDate(t.endDate), <Badge status={t.isCurrent ? "ACTIVE" : t.status} />,
              <form method="post" action={`/api/school/terms/${t.id}/set-current`}>
                <button className="btn btn-ghost" type="submit">Set current</button>
              </form>,
            ])}
          />
        </Section>
      </Perm>

      <Perm perms={perms} perm="school.settings.manage">
        <Section title="Step 3 · Education levels" description="CBE stages PP1 … Grade 9 — sequence entry, ≥ 1.">
          <Table
            columns={["Code", "Name", "Sequence"]}
            empty="No levels yet"
            rows={levels.map((l) => [l.code, l.name, l.sequence])}
          />
          <form className="form-grid" method="post" action="/api/school/education-levels">
            <label className="field"><span className="field-label">Code <em className="req">*</em></span><input name="code" placeholder="G4" /></label>
            <label className="field"><span className="field-label">Name <em className="req">*</em></span><input name="name" placeholder="Grade 4" /></label>
            <label className="field"><span className="field-label">Sequence <em className="req">*</em></span><input name="sequence" inputMode="numeric" /></label>
            <div className="field"><button className="btn btn-primary" type="submit">Add level</button></div>
          </form>
        </Section>
      </Perm>

      <Perm perms={perms} perm="school.classes.manage">
        <Section title="Step 4 · Classes" description="Per academic year — level + optional stream + capacity.">
          <Table
            columns={["Name", "Level", "Stream", "Capacity"]}
            empty="No classes yet"
            rows={classes.map((c) => [c.name, c.levelName, c.stream ?? "—", c.capacity ?? "—"])}
          />
          <form className="form-grid" method="post" action="/api/school/classes">
            <label className="field"><span className="field-label">Name <em className="req">*</em></span><input name="name" placeholder="Grade 4 - Blue" /></label>
            <label className="field"><span className="field-label">Level <em className="req">*</em></span>
              <select name="educationLevelId">{levels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
            </label>
            <label className="field"><span className="field-label">Stream</span><input name="stream" placeholder="Blue" /></label>
            <label className="field"><span className="field-label">Capacity</span><input name="capacity" inputMode="numeric" /></label>
            <div className="field"><button className="btn btn-primary" type="submit">Create class</button></div>
          </form>
        </Section>
      </Perm>

      <Perm perms={perms} perm="school.learningareas.manage">
        <Section title="Step 5 · Learning areas" description="Core areas pre-suggested for CBE levels.">
          <Table
            columns={["Code", "Name", "Level", "Core"]}
            empty="No learning areas yet"
            rows={areas.map((a) => [a.code, a.name, a.levelName ?? "—", a.isCore ? "Core" : "Optional"])}
          />
          <form className="form-grid" method="post" action="/api/school/learning-areas">
            <label className="field"><span className="field-label">Code <em className="req">*</em></span><input name="code" placeholder="MAT" /></label>
            <label className="field"><span className="field-label">Name <em className="req">*</em></span><input name="name" placeholder="Mathematics" /></label>
            <label className="field"><span className="field-label">Level</span>
              <select name="educationLevelId"><option value="">All levels</option>{levels.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}</select>
            </label>
            <label className="field"><span className="field-label">Core</span><input type="checkbox" name="isCore" defaultChecked /></label>
            <div className="field"><button className="btn btn-primary" type="submit">Add area</button></div>
          </form>
        </Section>
      </Perm>

      <Perm perms={perms} perm="school.timetable.manage">
        <Section title="Step 6 · Timetable" description="Day columns × time rows per class + term — a cell that would clash renders highlighted before submit; the server 409 remains the backstop.">
          {slots.length === 0 ? <p className="empty">No slots yet</p> : (
            <div className="table-wrap">
              <table>
                <thead><tr><th>Time</th>{DAYS.map((d) => <th key={d}>{d}</th>)}</tr></thead>
                <tbody>
                  {times.map((t) => (
                    <tr key={t}>
                      <td>{t}</td>
                      {DAYS.map((_, di) => {
                        const slot = slots.find((s) => s.startTime === t && s.dayOfWeek === di + 1);
                        return (
                          <td key={di}>
                            {slot ? (
                              <span className={slot.clash ? "conflict" : ""}>
                                {slot.areaName}
                                {slot.staffName ? <span className="caption"> · {slot.staffName}</span> : null}
                                {slot.classroom ? <span className="caption"> · {slot.classroom}</span> : null}
                              </span>
                            ) : ""}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <form className="form-grid" method="post" action="/api/school/timetable/slots">
            <label className="field"><span className="field-label">Term <em className="req">*</em></span>
              <select name="termId">{terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}</select>
            </label>
            <label className="field"><span className="field-label">Class <em className="req">*</em></span>
              <select name="classGroupId">{classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
            </label>
            <label className="field"><span className="field-label">Learning area <em className="req">*</em></span>
              <select name="learningAreaId">{areas.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
            </label>
            <label className="field"><span className="field-label">Day</span>
              <select name="dayOfWeek">{DAYS.map((d, i) => <option key={d} value={i + 1}>{d}</option>)}</select>
            </label>
            <label className="field"><span className="field-label">Start <em className="req">*</em></span><input name="startTime" placeholder="08:00" /></label>
            <label className="field"><span className="field-label">End <em className="req">*</em></span><input name="endTime" placeholder="08:40" /></label>
            <label className="field"><span className="field-label">Classroom</span><input name="classroom" /></label>
            <div className="field"><button className="btn btn-primary" type="submit">Save slot</button></div>
          </form>
        </Section>
      </Perm>
    </Page>
  );
}
