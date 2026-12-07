/** /finance/invoices/run — InvoiceRunScreen loader (reference server page). */
import { getTenantContext } from "../../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../../lib/prisma.ts";
import { listLearners } from "../../../../modules/learners/service.ts";
import { listInvoices } from "../../../../modules/billing/service.ts";
import { InvoiceRunScreen, type ChargeLineInfo, type InvoiceRowInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export default async function InvoiceRunPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;
  const terms = (await adapter.listTerms(ctx.tenantId)).map((t) => ({ id: t.id, name: t.name }));
  const termId = sp.termId ?? terms[0]?.id ?? "";

  const learnerRows = (await listLearners(ctx, adapter, { status: "ACTIVE", page: 1, pageSize: 100 })).rows;
  const learners = learnerRows.map((r: Record<string, unknown>) => ({
    id: S(r.id), admissionNumber: S(r.admissionNumber),
    fullName: [r.firstName, r.lastName].filter(Boolean).join(" "),
  }));
  const learnerId = sp.learnerId ?? "";

  // The fees→billing seam: billing NEVER imports the fees module.
  const chargeLines: ChargeLineInfo[] = learnerId && termId
    ? (await adapter.listChargeLines(ctx.tenantId, learnerId, termId)).map((l) => ({
        description: l.description, quantity: l.quantity ?? 1, unitAmount: Number(l.unitAmount),
      }))
    : [];

  const invoiceRows = (await listInvoices(ctx, adapter, { page: 1, pageSize: 20 })).rows;
  const invoices: InvoiceRowInfo[] = (invoiceRows as unknown as Record<string, unknown>[]).map((r) => ({
    id: S(r.id),
    invoiceNumber: S(r.invoiceNumber),
    learnerName: learners.find((l) => l.id === S(r.learnerId))?.fullName ?? S(r.learnerId),
    termName: terms.find((t) => t.id === S(r.termId))?.name ?? S(r.termId),
    totalAmount: Number(r.totalAmount) || 0,
    amountPaid: Number(r.amountPaid) || 0,
    status: S(r.status),
    dueDate: r.dueDate instanceof Date ? r.dueDate.toISOString() : S(r.dueDate),
  }));

  return (
    <InvoiceRunScreen
      terms={terms}
      learners={learners}
      selectedTermId={termId}
      selectedLearnerId={learnerId || undefined}
      chargeLines={chargeLines}
      invoices={invoices}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
