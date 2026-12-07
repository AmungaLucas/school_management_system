/**
 * Learners list — CONTRACT.md §2 (list) and the entry point for walkthrough 1.
 * Filters intersect with the context tenant server-side; the Exit/archive
 * action lives on the detail page, gated by `learners.archive`.
 */
import { Badge, Field, Page, Perm, Section, Table, formatDate } from "../../ui/kit.tsx";
import type { Perms } from "../../ui/kit.tsx";
import Link from "next/link";

export interface LearnerListRow {
  id: string;
  admissionNumber: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
  status: string;
  classGroupName?: string | null;
  admissionDate?: string | null;
}

export interface LearnersListProps {
  rows: LearnerListRow[];
  total: number;
  page: number;
  pageSize: number;
  filters: { status?: string; classGroupId?: string; search?: string };
  classes: Array<{ id: string; name: string }>;
  perms: Perms;
}

export const LEARNER_STATUSES = ["ACTIVE", "GRADUATED", "TRANSFERRED_OUT", "WITHDRAWN", "ARCHIVED"];

export function LearnersListScreen({ rows, total, page, pageSize, filters, classes, perms }: LearnersListProps) {
  const from = total === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, total);
  return (
    <Page
      title="Learners"
      subtitle={`Showing ${from}–${to} of ${total}`}
      actions={
        <Perm perms={perms} perm="learners.create">
          <Link className="btn btn-primary" href="/learners/new">Register learner</Link>
        </Perm>
      }
    >
      <Section title="Filters" description="Query is always intersected with the context tenant (CONTRACT §2).">
        <form className="form-grid" method="get" action="/learners">
          <Field label="Status">
            <select name="status" defaultValue={filters.status ?? ""}>
              <option value="">All statuses</option>
              {LEARNER_STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
            </select>
          </Field>
          <Field label="Class">
            <select name="classGroupId" defaultValue={filters.classGroupId ?? ""}>
              <option value="">All classes</option>
              {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </Field>
          <Field label="Search" hint="Name or admission number">
            <input name="search" defaultValue={filters.search ?? ""} placeholder="e.g. Amina" />
          </Field>
          <div className="field">
            <button className="btn btn-ghost" type="submit">Apply filters</button>
          </div>
        </form>
      </Section>
      <Section title="Register">
        <Table
          columns={["Adm. no", "Name", "Class", "Joined", "Status", ""]}
          empty="No learners match these filters"
          rows={rows.map((r) => [
            <a href={`/learners/${r.id}`}>{r.admissionNumber}</a>,
            [r.firstName, r.middleName, r.lastName].filter(Boolean).join(" "),
            r.classGroupName ?? "—",
            formatDate(r.admissionDate),
            <Badge status={r.status} />,
            <a className="btn btn-ghost" href={`/learners/${r.id}`}>Open</a>,
          ])}
        />
        <p className="caption">Page {page} · page size {pageSize} · page size is capped at 100 by the service.</p>
      </Section>
    </Page>
  );
}
