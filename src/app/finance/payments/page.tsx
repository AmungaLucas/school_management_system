/** /finance/payments — PaymentDeskScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { listLearners } from "../../../modules/learners/service.ts";
import { listInvoices, listPayments } from "../../../modules/billing/service.ts";
import { PaymentDeskScreen, type InvoiceBalanceInfo, type PaymentRowInfo, type ReceiptInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export default async function PaymentDeskPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;
  const method = sp.method ?? "CASH";

  const learnerRows = (await listLearners(ctx, adapter, { status: "ACTIVE", page: 1, pageSize: 100 })).rows;
  const learnerNames = new Map(
    learnerRows.map((r: Record<string, unknown>) => [
      S(r.id),
      [r.firstName, r.lastName].filter(Boolean).join(" "),
    ]),
  );

  const paymentRows = (await listPayments(ctx, adapter, { page: 1, pageSize: 10 })).rows;
  const payments: PaymentRowInfo[] = [];
  for (const r of paymentRows as unknown as Record<string, unknown>[]) {
    const allocations = await adapter.listAllocationsForPayment(S(r.id));
    const allocated = allocations.reduce((sum, a) => sum + Number(a.amount), 0);
    payments.push({
      id: S(r.id),
      reference: S(r.reference),
      learnerName: learnerNames.get(S(r.learnerId)) ?? S(r.payerName),
      amount: Number(r.amount) || 0,
      method: S(r.method),
      status: S(r.status),
      paidAt: r.paidAt instanceof Date ? r.paidAt.toISOString() : S(r.paidAt),
      unallocated: Math.round(((Number(r.amount) || 0) - allocated) * 100) / 100,
    });
  }

  const openInvoices = (
    await Promise.all([
      listInvoices(ctx, adapter, { status: "ISSUED", page: 1, pageSize: 20 }),
      listInvoices(ctx, adapter, { status: "PARTIALLY_PAID", page: 1, pageSize: 20 }),
    ])
  ).flatMap((res) => res.rows as unknown as Record<string, unknown>[]);
  const invoiceBalances: InvoiceBalanceInfo[] = openInvoices.map((r) => ({
    id: S(r.id),
    invoiceNumber: S(r.invoiceNumber),
    status: S(r.status),
    outstanding: Math.round(((Number(r.totalAmount) || 0) - (Number(r.amountPaid) || 0)) * 100) / 100,
  }));

  const newestConfirmed = payments.find((p) => p.status === "CONFIRMED");
  const receiptRow = newestConfirmed ? await adapter.findReceiptByPaymentId(newestConfirmed.id) : null;
  const receipt: ReceiptInfo | null = receiptRow
    ? {
        receiptNumber: S(receiptRow.receiptNumber),
        payerName: newestConfirmed?.learnerName ?? "",
        amount: Number(receiptRow.amount) || 0,
        method: newestConfirmed?.method ?? "—",
        issuedAt: receiptRow.issuedAt instanceof Date ? receiptRow.issuedAt.toISOString() : S(receiptRow.issuedAt),
        reference: newestConfirmed?.reference ?? "—",
      }
    : null;

  return (
    <PaymentDeskScreen
      method={method}
      learners={learnerRows.map((r: Record<string, unknown>) => ({
        id: S(r.id), admissionNumber: S(r.admissionNumber), fullName: learnerNames.get(S(r.id)) ?? "",
      }))}
      payments={payments}
      invoiceBalances={invoiceBalances}
      receipt={receipt}
      conflict={sp.conflict ?? null}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
