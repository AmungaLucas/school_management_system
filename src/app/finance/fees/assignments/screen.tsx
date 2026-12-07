/**
 * Fee assignment screen — fees CONTRACT (screen contract): learner search →
 * active assignments → assign with optional override (preview collapses to a
 * single structure-level line, mirroring §7) → CONFLICT surfaces inline.
 */
import { Badge, Button, Field, Money, Page, Perm, Section, Table, formatDate, formatKES } from "../../../../ui/kit.tsx";
import type { Perms } from "../../../../ui/kit.tsx";

export interface AssignmentRowInfo {
  id: string; learnerName: string; structureName: string; termName: string;
  customAmountOverride: number | null; status: string; assignedAt: string; startDate?: string | null;
}
export interface StructurePickOption { id: string; name: string; termName: string; classGroupName?: string | null; totalAmount: number; items: Array<{ name: string; amount: number }> }

export interface FeeAssignmentProps {
  search: string;
  learners: Array<{ id: string; admissionNumber: string; fullName: string }>;
  selectedLearnerId?: string;
  assignments: AssignmentRowInfo[];
  structures: StructurePickOption[];
  draft: { structureId?: string; overrideOn: boolean; overrideAmount?: number; startDate?: string; endDate?: string };
  conflict?: string | null;
  perms: Perms;
}

/** §7 preview: with the override on, the items collapse to one structure-level line. */
export function chargePreview(structure: StructurePickOption | undefined, overrideOn: boolean, overrideAmount?: number): Array<{ description: string; amount: number }> {
  if (!structure) return [];
  if (overrideOn) {
    return [{ description: structure.name, amount: overrideAmount ?? structure.totalAmount }];
  }
  return structure.items.map((i) => ({ description: i.name, amount: i.amount }));
}

export function FeeAssignmentScreen({ search, learners, selectedLearnerId, assignments, structures, draft, conflict, perms }: FeeAssignmentProps) {
  const selected = structures.find((s) => s.id === draft.structureId);
  const preview = chargePreview(selected, draft.overrideOn, draft.overrideAmount);
  return (
    <Perm perms={perms} perm="finance.fees.manage">
      <Page title="Fee assignment" subtitle="Assign fee structures to learners for a term. Cancelling frees the learner for re-assignment (active-only unique).">
        {conflict ? <p className="conflict">{conflict}</p> : null}

        <Section title="Find learner" description="A learnerId from another tenant simply matches nothing — lists never leak.">
          <form className="form-grid" method="get" action="/finance/fees/assignments">
            <Field label="Search" hint="Name or admission number">
              <input name="search" defaultValue={search} placeholder="e.g. Amina" />
            </Field>
            <div className="field"><button className="btn btn-ghost" type="submit">Search</button></div>
          </form>
          {learners.length > 0 ? (
            <Table
              columns={["Adm. no", "Name", ""]}
              empty="No learners match"
              rows={learners.map((l) => [
                l.admissionNumber, l.fullName,
                <a className="btn btn-ghost" href={`/finance/fees/assignments?search=${encodeURIComponent(search)}&learnerId=${l.id}`}>Open</a>,
              ])}
            />
          ) : null}
        </Section>

        {selectedLearnerId ? (
          <Section title="Active assignments">
            <Table
              columns={["Structure", "Term", "Override", "Valid from", "Status", ""]}
              empty="No assignments for this learner"
              rows={assignments.map((a) => [
                a.structureName, a.termName,
                a.customAmountOverride === null ? "—" : <Money value={a.customAmountOverride} />,
                formatDate(a.startDate ?? a.assignedAt),
                <Badge status={a.status} />,
                a.status === "ACTIVE" ? (
                  <form method="post" action={`/api/finance/fee-assignments/${a.id}/cancel`}>
                    <button className="btn btn-danger" type="submit">Cancel</button>
                  </form>
                ) : "—",
              ])}
            />
          </Section>
        ) : null}

        <Section title="Assign a structure" description="Term- and class-filtered picker. With the override on, billing sees a single structure-level line (CONTRACT §7).">
          <form className="form-grid" method="post" action="/api/finance/fee-assignments">
            <Field label="Structure" required>
              <select name="feeStructureId" defaultValue={draft.structureId ?? ""}>
                <option value="">Choose…</option>
                {structures.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} · {s.termName}{s.classGroupName ? ` · ${s.classGroupName}` : ""}</option>
                ))}
              </select>
            </Field>
            <Field label="Learner" required>
              <select name="learnerId" defaultValue={selectedLearnerId ?? ""}>
                <option value="">Choose…</option>
                {learners.map((l) => <option key={l.id} value={l.id}>{l.fullName} ({l.admissionNumber})</option>)}
              </select>
            </Field>
            <Field label="Custom override" hint="Replaces the item lines at billing time">
              <input type="checkbox" name="overrideOn" defaultChecked={draft.overrideOn} />
            </Field>
            {draft.overrideOn ? (
              <Field label="Override amount (KES)" hint="≥ 0, at most 2 decimals">
                <input name="overrideAmount" inputMode="decimal" defaultValue={draft.overrideAmount ?? ""} />
              </Field>
            ) : null}
            <Field label="Start date" required><input type="date" name="startDate" defaultValue={draft.startDate ?? ""} /></Field>
            <Field label="End date" hint="Must be after the start date"><input type="date" name="endDate" defaultValue={draft.endDate ?? ""} /></Field>
            <div className="field"><Button kind="primary">Assign structure</Button></div>
          </form>
          {selected ? (
            <Table
              columns={["Line description", "Amount"]}
              rows={preview.map((p) => [p.description, formatKES(p.amount)])}
            />
          ) : <p className="empty">Pick a structure to preview its charge lines.</p>}
        </Section>
      </Page>
    </Perm>
  );
}
