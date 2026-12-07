/**
 * Invoice run — billing CONTRACT screen contract, walkthrough 1: bursar
 * selects term + learner, previews the charge lines resolved through
 * listChargeLines (the fees seam), generates a DRAFT, then issues.
 */
import { Badge, Button, Field, Money, Page, Perm, Section, Table, formatDate } from "../../../../ui/kit.tsx";
import type { Perms } from "../../../../ui/kit.tsx";

export interface ChargeLineInfo { description: string; quantity: number; unitAmount: number }
export interface InvoiceRowInfo { id: string; invoiceNumber: string; learnerName: string; termName: string; totalAmount: number; amountPaid: number; status: string; dueDate: string }

export interface InvoiceRunProps {
  terms: Array<{ id: string; name: string }>;
  learners: Array<{ id: string; admissionNumber: string; fullName: string }>;
  selectedTermId: string;
  selectedLearnerId?: string;
  chargeLines: ChargeLineInfo[];
  invoices: InvoiceRowInfo[];
  conflict?: string | null;
  perms: Perms;
}

/** Exact money math happens in the service (integer cents); this is display-only. */
export function invoiceTotal(lines: ChargeLineInfo[]): number {
  return lines.reduce((sum, l) => sum + Math.round(l.unitAmount * 100) * l.quantity, 0) / 100;
}

export function InvoiceRunScreen({ terms, learners, selectedTermId, selectedLearnerId, chargeLines, invoices, conflict, perms }: InvoiceRunProps) {
  const total = invoiceTotal(chargeLines);
  return (
    <Perm perms={perms} perm="finance.invoices.view">
      <Page title="Invoice run" subtitle="Term → learner → charge preview → DRAFT → ISSUED. Empty line set answers 409 “no charges”.">
        {conflict ? <p className="conflict">{conflict}</p> : null}

        <Section title="Pick learner + term">
          <form className="form-grid" method="get" action="/finance/invoices/run">
            <Field label="Term" required>
              <select name="termId" defaultValue={selectedTermId}>
                {terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </Field>
            <Field label="Learner" required>
              <select name="learnerId" defaultValue={selectedLearnerId ?? ""}>
                <option value="">Choose…</option>
                {learners.map((l) => <option key={l.id} value={l.id}>{l.fullName} ({l.admissionNumber})</option>)}
              </select>
            </Field>
            <div className="field"><button className="btn btn-ghost" type="submit">Preview charges</button></div>
          </form>
        </Section>

        {selectedLearnerId ? (
          <Section title="Charge-line preview" description="Resolved by BillingDb.listChargeLines — ACTIVE assignments whose structure term matches; an override assignment contributes one structure-level line.">
            <Table
              columns={["Description", "Qty", "Unit amount", "Line total"]}
              empty="No charges for this learner + term — generate answers 409 CONFLICT"
              rows={chargeLines.map((l) => [l.description, l.quantity, <Money value={l.unitAmount} />, <Money value={l.unitAmount * l.quantity} />])}
              footer={<span>Invoice total: <b><Money value={total} /></b></span>}
            />
            <Perm perms={perms} perm="finance.invoices.issue">
              <form className="form-grid" method="post" action="/api/finance/invoices/generate">
                <input type="hidden" name="learnerId" value={selectedLearnerId ?? ""} />
                <input type="hidden" name="termId" value={selectedTermId} />
                <Field label="Due date" hint="Defaults to the term's end date; must be today or later (UTC)">
                  <input type="date" name="dueDate" />
                </Field>
                <Field label="Note"><input name="note" placeholder="Term 1 fees" /></Field>
                <Field label="Invoice number" hint="Optional — INV/<year>/<seq> generated when omitted"><input name="invoiceNumber" /></Field>
                <div className="field"><Button kind="primary" disabled={chargeLines.length === 0}>Generate DRAFT invoice</Button></div>
              </form>
            </Perm>
          </Section>
        ) : null}

        <Section title="Invoices" description="Issue moves DRAFT → ISSUED; cancel needs zero allocations (service re-checks, 409 otherwise).">
          <Table
            columns={["Invoice", "Learner", "Term", "Due", "Total", "Paid", "Status", ""]}
            empty="No invoices yet"
            rows={invoices.map((i) => [
              i.invoiceNumber, i.learnerName, i.termName, formatDate(i.dueDate),
              <Money value={i.totalAmount} />, <Money value={i.amountPaid} />, <Badge status={i.status} />,
              <Perm perms={perms} perm="finance.invoices.issue">
                {i.status === "DRAFT" ? (
                  <>
                    <form method="post" action={`/api/finance/invoices/${i.id}/issue`}>
                      <button className="btn btn-primary" type="submit">Issue</button>
                    </form>
                    <form method="post" action={`/api/finance/invoices/${i.id}/cancel`}>
                      <button className="btn btn-danger" type="submit">Cancel</button>
                    </form>
                  </>
                ) : "—"}
              </Perm>,
            ])}
          />
        </Section>
      </Page>
    </Perm>
  );
}
