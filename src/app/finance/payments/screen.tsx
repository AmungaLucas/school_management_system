/**
 * Payment desk — billing CONTRACT walkthroughs: record walk-in / M-Pesa
 * payment (code box only for MPESA), PENDING → CONFIRM, allocation dialog
 * (client pre-check mirrors invariants 1–3; server re-validates), receipt
 * print (blocked after first issue).
 */
import { Badge, Button, Field, Money, Page, Perm, Section, Table, formatDate } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export const PAYMENT_METHODS = ["MPESA", "BANK_TRANSFER", "CASH", "CHEQUE", "OTHER"] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export interface PaymentRowInfo { id: string; reference: string; learnerName: string; amount: number; method: string; status: string; paidAt: string; unallocated: number }
export interface InvoiceBalanceInfo { id: string; invoiceNumber: string; outstanding: number; status: string }
export interface ReceiptInfo { receiptNumber: string; payerName: string; amount: number; method: string; issuedAt: string; reference: string }

export interface PaymentDeskProps {
  method: string;
  learners: Array<{ id: string; admissionNumber: string; fullName: string }>;
  payments: PaymentRowInfo[];
  invoiceBalances: InvoiceBalanceInfo[];
  receipt?: ReceiptInfo | null;
  conflict?: string | null;
  perms: Perms;
}

/** M-Pesa code is required exactly when the method is MPESA (strict money rule). */
export function needsMpesaCode(method: string): boolean {
  return method === "MPESA";
}

/**
 * Client pre-check of the allocation invariants (verbatim, CONTRACT §6):
 * 1. payment must be CONFIRMED; 2. each line ≤ outstanding balance; 3. the
 * running sum ≤ the payment's unallocated remainder. All in integer cents.
 */
export function validateAllocation(
  lines: Array<{ invoiceId: string; amount: number }>,
  remainder: number,
  balances: Record<string, number>,
  paymentStatus: string,
): string[] {
  const errors: string[] = [];
  const cents = (v: number) => Math.round(v * 100);
  if (paymentStatus !== "CONFIRMED") errors.push("status: the payment must be CONFIRMED — never allocate PENDING/FAILED/REVERSED money");
  if (lines.length < 1 || lines.length > 20) errors.push("lines: 1–20 lines per request");
  const seen = new Set<string>();
  let runningCents = 0;
  for (const [i, line] of lines.entries()) {
    if (seen.has(line.invoiceId)) errors.push(`lines[${i}].invoiceId: duplicate invoice in one request`);
    seen.add(line.invoiceId);
    if ((balances[line.invoiceId] ?? 0) <= 0) errors.push(`lines[${i}]: invoice must be ISSUED or PARTIALLY_PAID with an outstanding balance`);
    if (line.amount > (balances[line.invoiceId] ?? 0)) errors.push(`lines[${i}]: amount exceeds the invoice's outstanding balance`);
    runningCents += cents(line.amount);
  }
  if (runningCents > cents(remainder)) errors.push("remainder: the running sum of lines exceeds the payment's unallocated remainder");
  return errors;
}

export function ReceiptPrint({ receipt }: { receipt: ReceiptInfo }) {
  return (
    <div className="receipt">
      <h3>Fee Receipt</h3>
      <p className="rec-no">{receipt.receiptNumber} · {formatDate(receipt.issuedAt)}</p>
      <dl>
        <dt>Payer</dt><dd>{receipt.payerName}</dd>
        <dt>Payment ref</dt><dd>{receipt.reference}</dd>
        <dt>Method</dt><dd>{receipt.method.replace(/_/g, " ")}</dd>
        <dt>Amount</dt><dd><Money value={receipt.amount} /></dd>
      </dl>
    </div>
  );
}

export function PaymentDeskScreen({ method, learners, payments, invoiceBalances, receipt, conflict, perms }: PaymentDeskProps) {
  const allocationErrors = validateAllocation(
    invoiceBalances.slice(0, 2).map((i) => ({ invoiceId: i.id, amount: i.outstanding })),
    payments[0]?.unallocated ?? 0,
    Object.fromEntries(invoiceBalances.map((i) => [i.id, i.outstanding])),
    payments[0]?.status ?? "PENDING",
  );
  return (
    <Page title="Payment desk" subtitle="Record walk-in / M-Pesa payments, confirm, allocate across invoices, issue the receipt.">
      {conflict ? <p className="conflict">{conflict}</p> : null}

      <Perm perms={perms} perm="finance.payments.record">
        <Section title="Record payment" description="Money math runs in integer cents; the M-Pesa receipt code is stored as Payment.mpesaReceiptNumber.">
          <form className="form-grid" method="post" action="/api/finance/payments">
            <Field label="Learner" required>
              <select name="learnerId">
                {learners.map((l) => <option key={l.id} value={l.id}>{l.fullName} ({l.admissionNumber})</option>)}
              </select>
            </Field>
            <Field label="Amount (KES)" required hint="≥ 0, at most 2 decimals">
              <input name="amount" inputMode="decimal" placeholder="15000.75" />
            </Field>
            <Field label="Method" required>
              <select name="method" defaultValue={method}>
                {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m.replace(/_/g, " ")}</option>)}
              </select>
            </Field>
            {needsMpesaCode(method) ? (
              <Field label="M-Pesa receipt code" required hint="Safaricom code, 8–15 chars A–Z0–9">
                <input name="mpesaCode" placeholder="SBK4QR7XYZ1" />
              </Field>
            ) : null}
            <Field label="Payer phone" hint="Mirrored to mpesaPhoneNumber for M-Pesa"><input name="payerPhone" placeholder="0712 345 678" /></Field>
            <Field label="Reference" hint="Optional — PAY/<year>/<seq> generated when taken"><input name="reference" /></Field>
            <div className="field"><Button kind="primary">Record (PENDING)</Button></div>
          </form>
        </Section>

        <Section title="Payments" description="Confirm moves PENDING → CONFIRMED; an MPESA payment without a stored code cannot be confirmed (409).">
          <Table
            columns={["Reference", "Learner", "Amount", "Method", "Paid at", "Unallocated", "Status", ""]}
            empty="No payments yet"
            rows={payments.map((p) => [
              p.reference, p.learnerName, <Money value={p.amount} />, p.method.replace(/_/g, " "), formatDate(p.paidAt),
              <Money value={p.unallocated} />, <Badge status={p.status} />,
              p.status === "PENDING" ? (
                <form method="post" action={`/api/finance/payments/${p.id}/confirm`}>
                  <button className="btn btn-primary" type="submit">Confirm</button>
                </form>
              ) : "—",
            ])}
          />
        </Section>
      </Perm>

      <Perm perms={perms} perm="finance.payments.allocate">
        <Section title="Allocation dialog" description="Shows the payment's unallocated remainder and each invoice's outstanding balance; the client pre-checks invariants 1–3, the server re-validates in full before any write.">
          {allocationErrors.length > 0 ? <p className="conflict">{allocationErrors.join(" · ")}</p> : null}
          <Table
            columns={["Invoice", "Status", "Outstanding", "Allocate amount"]}
            empty="No open invoices"
            rows={invoiceBalances.map((i) => [
              i.invoiceNumber, <Badge status={i.status} />, <Money value={i.outstanding} />,
              <input name={`alloc.${i.id}`} inputMode="decimal" placeholder="0.00" />,
            ])}
            footer={<span>Unallocated remainder of newest payment: <b><Money value={payments[0]?.unallocated ?? 0} /></b></span>}
          />
          <Button kind="primary">Allocate</Button>
        </Section>
      </Perm>

      <Perm perms={perms} perm="finance.receipts.issue">
        <Section title="Receipt" description="One receipt per payment — a second call answers 409. Full allocation is NOT required.">
          {receipt ? (
            <>
              <ReceiptPrint receipt={receipt} />
              <p className="caption">Print-friendly layout (print styles hide chrome automatically).</p>
            </>
          ) : (
            <p className="empty">No receipt issued for the newest payment yet.</p>
          )}
        </Section>
      </Perm>
    </Page>
  );
}
