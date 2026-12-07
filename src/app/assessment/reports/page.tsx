/**
 * Term report cards screen (audit Ch.5 §5.3 P1): the artifact parents and head
 * teachers argue about, built directly on stored marks. Pick a learner and a
 * term; the card aggregates every recorded learning area across the term's
 * assessment periods and maps averages to the school's grading bands. Print
 * (Ctrl+P / Cmd+P) produces the paper copy for the term meeting.
 */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { prismaAdapter } from "../../../lib/api.ts";
import { listLearners } from "../../../modules/learners/service.ts";
import { termReportCard } from "../../../modules/assessment/report-card.ts";
import { Page, Section, Table, Money, hasPerm } from "../../../ui/kit.tsx";
import { ForbiddenCard } from "../../forbidden.tsx";
import { PrintButton } from "./print-button.tsx";

export const dynamic = "force-dynamic";

export default async function ReportsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  if (!hasPerm(ctx.permissions, "assessment.reports.view")) return <ForbiddenCard what="report cards" />;

  const sp = await searchParams;
  const [learnerList, terms] = await Promise.all([
    listLearners(ctx, prismaAdapter, { page: 1, pageSize: 100 }),
    prismaAdapter.listTerms(ctx.tenantId),
  ]);
  const learnerRows = learnerList.rows as unknown as Array<{ id: string; admissionNumber: string; firstName: string; lastName: string }>;
  const learnerId = sp.learnerId ?? "";
  const termId = sp.termId ?? terms[0]?.id ?? "";

  const card = learnerId && termId ? await termReportCard(ctx, prismaAdapter, { learnerId, termId }) : null;

  return (
    <Page
      title="Term report cards"
      subtitle="Marks → averages → CBE performance levels. One card per learner per term."
      actions={<PrintButton />}
    >
      <Section title="Choose learner and term">
        <form method="get" className="report-picker">
          <label className="field-label" htmlFor="learnerId">Learner</label>
          <select id="learnerId" name="learnerId" defaultValue={learnerId} required>
            <option value="">— select learner —</option>
            {learnerRows.map((l) => (
              <option key={l.id} value={l.id}>{l.admissionNumber} · {[l.firstName, l.lastName].join(" ")}</option>
            ))}
          </select>
          <label className="field-label" htmlFor="termId">Term</label>
          <select id="termId" name="termId" defaultValue={termId} required>
            {terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
          <button className="btn btn-primary" type="submit">Show report card</button>
        </form>
      </Section>

      {card ? (
        <Section title={`Report card — ${card.learner.name} (${card.learner.admissionNumber}) — ${card.term.name}`}>
          <p className="print-line">
            Overall average: <strong>{card.overallAverage ?? "—"}</strong>
            {card.overallBand ? <> · Performance level: <strong>{card.overallBand}</strong></> : null}
            {" "}· Graded areas: {card.gradedAreas}{card.unrecordedAreas > 0 ? <> · Unrecorded: {card.unrecordedAreas}</> : null}
          </p>
          <Table
            columns={["Learning area", "Scores", "Average", "Performance level"]}
            empty="No marks recorded for this learner in this term yet."
            rows={card.areas.map((a) => [
              a.learningAreaName,
              a.scores.map((s) => `${s.periodName}: ${s.score ?? "—"}`).join(" · "),
              a.average ?? "—",
              a.band ?? "—",
            ])}
          />
          <p className="hint print-hide">
            Grading bands are the school's own configuration (PUT /api/assessment/grading-bands); the demo school is
            seeded with the CBE-style five levels.
          </p>
        </Section>
      ) : (
        <Section title="Report card">
          <p>Select a learner and term to build the card.</p>
        </Section>
      )}
    </Page>
  );
}
