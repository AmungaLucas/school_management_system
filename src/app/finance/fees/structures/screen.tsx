/**
 * Fee structure builder — fees CONTRACT (screen contract): term + class
 * selects → that class+term's structures → per-structure item grid with the
 * running totalAmount. Rendered only for finance.fees.manage holders.
 */
import { Badge, Button, Field, Money, Page, Perm, Section, Table, formatKES } from "../../../../ui/kit.tsx";
import type { Perms } from "../../../../ui/kit.tsx";

export interface StructureRowInfo { id: string; name: string; classGroupName?: string | null; totalAmount: number; isActive: boolean }
export interface ItemRowInfo { id: string; name: string; amount: number; feeCategoryId?: string | null; isMandatory: boolean; sortOrder?: number | null }

export interface FeeStructureBuilderProps {
  terms: Array<{ id: string; name: string }>;
  classGroups: Array<{ id: string; name: string }>;
  selectedTermId: string;
  selectedClassGroupId: string;
  structures: StructureRowInfo[];
  selectedStructure?: {
    id: string;
    name: string;
    totalAmount: number;
    items: ItemRowInfo[];
    categories: Array<{ id: string; name: string }>;
  } | null;
  conflict?: string | null;
  perms: Perms;
}

export function FeeStructureBuilderScreen({
  terms, classGroups, selectedTermId, selectedClassGroupId, structures, selectedStructure, conflict, perms,
}: FeeStructureBuilderProps) {
  return (
    <Perm perms={perms} perm="finance.fees.manage">
      <Page
        title="Fee structure builder"
        subtitle="One structure name per class + term (service pre-check + DB unique, schema gap closed 2026-12-07)."
      >
        {conflict ? <p className="conflict">{conflict}</p> : null}
        <Section title="Scope" description="Context-tenant options only.">
          <form className="form-grid" method="get" action="/finance/fees/structures">
            <Field label="Term" required>
              <select name="termId" defaultValue={selectedTermId}>
                {terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </Field>
            <Field label="Class" required>
              <select name="classGroupId" defaultValue={selectedClassGroupId}>
                {classGroups.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            <div className="field"><button className="btn btn-ghost" type="submit">Load structures</button></div>
          </form>
        </Section>

        <Section title="Structures for this class + term">
          <Table
            columns={["Name", "Class", "Total", "Status", ""]}
            empty="No fee structures for this class + term yet"
            rows={structures.map((s) => [
              s.name, s.classGroupName ?? "School-wide", <Money value={s.totalAmount} />, <Badge status={s.isActive ? "ACTIVE" : "CANCELLED"} />,
              <a className="btn btn-ghost" href={`/finance/fees/structures?termId=${encodeURIComponent(selectedTermId)}&classGroupId=${encodeURIComponent(selectedClassGroupId)}&structureId=${s.id}`}>Open</a>,
            ])}
          />
        </Section>

        {selectedStructure ? (
          <Section title={`Items — ${selectedStructure.name}`}
            description="totalAmount is recomputed after every item write (round2-stable).">
            <Table
              columns={["#", "Name", "Category", "Amount", "Mandatory", "Sort order"]}
              empty="No items yet — add the first one below"
              rows={selectedStructure.items.map((i) => [
                selectedStructure.items.indexOf(i) + 1,
                i.name,
                selectedStructure.categories.find((c) => c.id === i.feeCategoryId)?.name ?? "—",
                <Money value={i.amount} />,
                i.isMandatory ? "Yes" : "No",
                i.sortOrder ?? "—",
              ])}
              footer={<span>Running total: <b>{formatKES(selectedStructure.totalAmount)}</b></span>}
            />
            <form className="form-grid" method="post" action={`/api/finance/fee-structures/${selectedStructure.id}/items`}>
              <Field label="Item name" required><input name="name" placeholder="Tuition" /></Field>
              <Field label="Category">
                <select name="feeCategoryId">
                  <option value="">Uncategorised</option>
                  {selectedStructure.categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </Field>
              <Field label="Amount (KES)" required hint="≥ 0, at most 2 decimals"><input name="amount" inputMode="decimal" placeholder="12000.50" /></Field>
              <Field label="Sort order" hint="Whole number ≥ 0"><input name="sortOrder" inputMode="numeric" /></Field>
              <Field label="Mandatory"><input type="checkbox" name="isMandatory" defaultChecked /></Field>
              <div className="field"><Button kind="primary">Add item</Button></div>
            </form>
          </Section>
        ) : null}

        <Section title="New structure" description="academicYearId derives from the term, educationLevelId from the class; boardingType defaults to BOTH.">
          <form className="form-grid" method="post" action="/api/finance/fee-structures">
            <Field label="Name" required><input name="name" placeholder="Grade 4 Term 1 Core" /></Field>
            <Field label="Term" required>
              <select name="termId" defaultValue={selectedTermId}>
                {terms.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
            </Field>
            <Field label="Class" required>
              <select name="classGroupId" defaultValue={selectedClassGroupId}>
                {classGroups.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
            <Field label="Campus"><input name="campusId" placeholder="cmp_main (optional)" /></Field>
            <Field label="Notes"><input name="notes" placeholder="Includes lunch programme" /></Field>
            <div className="field"><Button kind="primary">Create structure</Button></div>
          </form>
        </Section>
      </Page>
    </Perm>
  );
}
