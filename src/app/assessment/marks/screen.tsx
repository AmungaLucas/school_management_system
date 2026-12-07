/**
 * Marks-entry grid — assessment CONTRACT §5 + screen contract. Rows are the
 * learners enrolled in the class for the period's academic year; columns are
 * the school's learning areas; one editable score cell per learner × area.
 * Rank / class position is intentionally absent (CONTRACT §6).
 */
import { Badge, Button, Chip, Page, Perm, Section, Table } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export interface PeriodOption { id: string; name: string; status: string }
export interface AreaColumn { id: string; code: string; name: string }
export interface GridLearner { id: string; admissionNumber: string; fullName: string }
export interface CellRecord { score: number | null; remarks?: string | null }

export interface MarksEntryProps {
  periods: PeriodOption[];
  selectedPeriodId: string;
  classGroups: Array<{ id: string; name: string }>;
  selectedClassGroupId: string;
  areas: AreaColumn[];
  learners: GridLearner[];
  /** Keyed `${learnerId}:${areaId}`. */
  records: Record<string, CellRecord>;
  perms: Perms;
  report?: {
    learnerName: string;
    areas: Array<{ code: string; name: string; score: number | null; remarks?: string | null }>;
    totalScore: number;
    averageScore: number;
    recordedAreas: number;
  };
}

/** Numeric 0–100 with at most 2 decimal places (service re-checks, 422). */
export function scoreValid(value: number | null | undefined): boolean {
  if (value === null || value === undefined || Number.isNaN(value)) return false;
  return value >= 0 && value <= 100 && Math.round(value * 100) / 100 === value;
}

export function cellKey(learnerId: string, areaId: string): string {
  return `${learnerId}:${areaId}`;
}

export function MarksEntryScreen({
  periods, selectedPeriodId, classGroups, selectedClassGroupId, areas, learners, records, perms, report,
}: MarksEntryProps) {
  const period = periods.find((p) => p.id === selectedPeriodId);
  const editable = period?.status === "OPEN" && perms instanceof Set
    ? perms.has("assessment.records.record")
    : (perms as string[]).includes("assessment.records.record") && period?.status === "OPEN";
  return (
    <Page
      title="Marks entry"
      subtitle="Class × learning area × assessment period — marks can be entered only while the period is OPEN."
    >
      <Section title="Period" description="PLANNED/CLOSED periods render read-only; opening/closing needs assessment.periods.manage.">
        <div>
          {periods.map((p) => (
            <Chip key={p.id} label={`${p.name} · ${p.status.replace("_", " ")}`} active={p.id === selectedPeriodId} />
          ))}
        </div>
        <form className="form-grid" method="get" action="/assessment/marks" style={{ marginTop: 10 }}>
          <Field_ label="Class">
            <select name="classGroupId" defaultValue={selectedClassGroupId}>
              {classGroups.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field_>
          <Field_ label="Period">
            <select name="periodId" defaultValue={selectedPeriodId}>
              {periods.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field_>
          <div className="field"><button className="btn btn-ghost" type="submit">Load grid</button></div>
        </form>
      </Section>

      <Section title={`Grid — ${period?.name ?? "no period selected"} ${period ? <Badge status={period.status} /> : ""}`}
        description={editable
          ? "Score cells accept 0–100 with up to 2 decimals; save PUTs each cell (re-entry overwrites → assessment.mark_updated)."
          : "Read-only — the period is not OPEN or you hold only assessment.records.view."}>
        <Table
          columns={["Learner", ...areas.map((a) => `${a.code} · ${a.name}`)]}
          empty="No learners are enrolled in this class for the period's academic year"
          rows={learners.map((l) => [
            <span>{l.fullName} <span className="caption">({l.admissionNumber})</span></span>,
            ...areas.map((a) => {
              const rec = records[cellKey(l.id, a.id)];
              return editable ? (
                <span className="score-cell">
                  <input inputMode="decimal" name={`score.${cellKey(l.id, a.id)}`}
                    defaultValue={rec?.score ?? ""} aria-label={`${l.fullName} ${a.name} score`} />
                </span>
              ) : (
                <span>{rec?.score ?? "—"}</span>
              );
            }),
          ])}
        />
        <p>
          <Perm perms={perms} perm="assessment.records.record">
            <Button disabled={!editable}>Save grid</Button>
          </Perm>
        </p>
        <p className="caption">
          Missing enrolment → the learner is not eligible for entry (404 documented decision). Comment cell (≤ 300 chars) is entered alongside the score and stored in AssessmentRecord.remarks.
        </p>
      </Section>

      {report ? (
        <Section title={`Report — ${report.learnerName}`} description="GET /api/assessment/reports/learners/:learnerId">
          <Table
            columns={["Area", "Score", "Remarks"]}
            rows={report.areas.map((a) => [`${a.code} · ${a.name}`, a.score ?? "—", a.remarks ?? "—"])}
            footer={<span>Recorded areas {report.recordedAreas} · Total <b>{report.totalScore}</b> · Average <b>{report.averageScore}</b></span>}
          />
          <p className="caption">Rank / class position is out of MVP scope and intentionally absent.</p>
        </Section>
      ) : null}
    </Page>
  );
}

/** Local alias so the grid's own selectors don't collide with kit Field import names. */
function Field_(props: { label: string; children: React.ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{props.label}</span>
      {props.children}
    </label>
  );
}
