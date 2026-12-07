/**
 * Parent portal child view (audit Ch.5 §5.4 P1): fee statement, attendance
 * history and results summary for ONE of the guardian's children. The portal
 * service throws NotFound unless the signed-in guardian is linked to this
 * learner, so URL guessing never crosses a family boundary.
 */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { prismaAdapter } from "../../../lib/api.ts";
import { childFeeSummary, childAttendanceSummary, childResultsSummary } from "../../../modules/portal/service.ts";
import { Page, Section, Table, Money, Badge, formatDate } from "../../../ui/kit.tsx";
import { NotFoundCard } from "../not-found-card.tsx";

export const dynamic = "force-dynamic";

export default async function ParentLearnerPage({
  params,
  searchParams,
}: {
  params: Promise<{ learnerId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { learnerId } = await params;
  const sp = await searchParams;
  const ctx = await getTenantContext();

  let fees: Awaited<ReturnType<typeof childFeeSummary>> | null = null;
  let attendance: Awaited<ReturnType<typeof childAttendanceSummary>> | null = null;
  let results: Awaited<ReturnType<typeof childResultsSummary>> | null = null;
  let notFound = false;
  try {
    fees = await childFeeSummary(prismaAdapter, ctx.userId, learnerId);
    attendance = await childAttendanceSummary(prismaAdapter, ctx.userId, learnerId);
  } catch {
    notFound = true;
  }

  if (notFound || !fees) {
    return <NotFoundCard what="This learner is not linked to your guardian account" />;
  }

  // Results need a term; default to the current term of the learner's school year.
  try {
    const learner = await prismaAdapter.findLearnerById(learnerId);
    const terms = learner ? await prismaAdapter.listTermsForSchoolYear(ctx.tenantId, (await prismaAdapter.listAcademicYears(ctx.tenantId)).find((y) => y.isCurrent)?.id ?? "") : [];
    const termId = sp.termId ?? terms.find((t) => t.isCurrent)?.id ?? terms[terms.length - 1]?.id ?? "";
    if (termId) results = await childResultsSummary(prismaAdapter, ctx.userId, learnerId, termId);
  } catch {
    results = null;
  }

  return (
    <Page
      title={fees.invoices.length > 0 ? "Your child's school account" : "Your child"}
      subtitle="Read-only: fees, attendance and results. Contact the school office for corrections."
    >
      <Section title="Fee statement">
        {fees.invoices.length === 0 ? (
          <p>No invoices yet.</p>
        ) : (
          <>
            <Table
              columns={["Invoice", "Term", "Billed", "Paid", "Balance", "Due", "Status"]}
              rows={fees.invoices.map((i) => [
                i.invoiceNumber,
                i.termName,
                <Money key={`${i.invoiceNumber}-b`} value={i.totalAmount} />,
                <Money key={`${i.invoiceNumber}-p`} value={i.amountPaid} />,
                <Money key={`${i.invoiceNumber}-bal`} value={i.balance} />,
                i.dueDate,
                <Badge key={`${i.invoiceNumber}-s`} status={i.status} />,
              ])}
            />
            <p>
              Total billed <Money value={fees.totalBilled} /> · paid <Money value={fees.totalPaid} /> · balance{" "}
              <strong><Money value={fees.totalBalance} /></strong>
            </p>
          </>
        )}
        {fees.payments.length > 0 ? (
          <Table
            columns={["Payment", "Method", "Amount", "Status", "Date"]}
            rows={fees.payments.map((p) => [
              p.reference,
              p.method,
              <Money key={`${p.reference}-a`} value={p.amount} />,
              <Badge key={`${p.reference}-s`} status={p.status} />,
              p.paidAt ? formatDate(p.paidAt) : "—",
            ])}
          />
        ) : null}
      </Section>

      {attendance ? (
        <Section title="Attendance (recent days)">
          <p>
            Present {attendance.present} · Absent {attendance.absent} · Late {attendance.late}
          </p>
          <Table
            columns={["Date", "Status", "Remarks"]}
            rows={attendance.days.map((d) => [
              d.date,
              <Badge key={d.date} status={d.status} />,
              d.remarks ?? "—",
            ])}
          />
        </Section>
      ) : null}

      {results ? (
        <Section title={`Results — ${results.term.name}`}>
          {results.areas.length === 0 ? (
            <p>No marks recorded yet for this term.</p>
          ) : (
            <Table
              columns={["Learning area", "Scores", "Average", "Performance level"]}
              rows={results.areas.map((a) => [
                a.learningAreaName,
                a.scores.map((s) => `${s.periodName}: ${s.score ?? "—"}`).join(" · "),
                a.average ?? "—",
                a.band ?? "—",
              ])}
            />
          )}
        </Section>
      ) : null}
    </Page>
  );
}
