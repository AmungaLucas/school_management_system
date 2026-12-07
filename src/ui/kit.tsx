/**
 * SchoolManSys UI kit — pure, synchronous presentational components shared by
 * every screen. No React state, no hooks: screens are server components that
 * receive already-loaded data plus the acting context's permission set, so
 * the kit renders with plain renderToString in tests (tests/ui).
 *
 * Permission rule (every CONTRACT.md): a screen renders ONLY actions the
 * context's permission set allows — <Perm> removes the action from the DOM,
 * it never merely disables it.
 */
import type { ReactNode } from "react";

export type Perms = Set<string> | string[];

export function hasPerm(perms: Perms | undefined | null, code: string): boolean {
  if (!perms) return false;
  const set = perms instanceof Set ? perms : new Set(perms);
  return set.has(code);
}

/** KES money rendering — 2 decimals, thousands separators, no float drift display. */
export function formatKES(value: number | null | undefined): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "KES —";
  return `KES ${value.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatDate(value: string | Date | null | undefined): string {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  return Number.isNaN(d.getTime()) ? "—" : d.toISOString().slice(0, 10);
}

/** Renders children only when the context holds the permission code. */
export function Perm({ perms, perm, children }: { perms?: Perms | null; perm: string; children: ReactNode }) {
  return hasPerm(perms, perm) ? <>{children}</> : null;
}

const BADGE_TONES: Record<string, string> = {
  active: "green", open: "green", issued: "green", paid: "green", confirmed: "green",
  present: "green", converted: "green", accepted: "green", completed: "green",
  suspended: "amber", pending: "amber", planned: "amber", draft: "amber",
  pending_activation: "amber", invited: "amber", waitlisted: "amber", follow_up: "amber",
  under_review: "blue", interview_scheduled: "blue", in_progress: "blue", partial: "blue",
  partially_paid: "blue", new: "blue", trialing: "blue",
  archived: "red", rejected: "red", cancelled: "red", revoked: "red",
  expired: "red", withdrawn: "red", failed: "red", absent: "red", overdue: "red",
};

function slug(status: string): string {
  return status.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

export function Badge({ status }: { status: string }) {
  const key = slug(status);
  return <span className={`badge badge-${BADGE_TONES[key] ?? "gray"}`}>{status.replace(/_/g, " ")}</span>;
}

export function Chip({ label, active = false }: { label: string; active?: boolean }) {
  return <span className={`chip${active ? " chip-active" : ""}`}>{label}</span>;
}

export function Money({ value }: { value: number | null | undefined }) {
  return <span className="money">{formatKES(value)}</span>;
}

export function Page({ title, subtitle, actions, children }: {
  title: string; subtitle?: string; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <main className="page">
      <header className="page-head">
        <div>
          <h1>{title}</h1>
          {subtitle ? <p className="page-sub">{subtitle}</p> : null}
        </div>
        {actions ? <div className="page-actions">{actions}</div> : null}
      </header>
      {children}
    </main>
  );
}

export function Section({ title, description, actions, children }: {
  title: string; description?: string; actions?: ReactNode; children: ReactNode;
}) {
  return (
    <section className="card">
      <div className="card-head">
        <div>
          <h2>{title}</h2>
          {description ? <p className="card-sub">{description}</p> : null}
        </div>
        {actions ? <div className="card-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Table({ columns, rows, empty = "Nothing here yet", footer }: {
  columns: string[]; rows: ReactNode[][]; empty?: string; footer?: ReactNode;
}) {
  if (rows.length === 0) return <EmptyState message={empty} />;
  return (
    <div className="table-wrap">
      <table>
        <thead><tr>{columns.map((c) => <th key={c}>{c}</th>)}</tr></thead>
        <tbody>
          {rows.map((cells, i) => (
            <tr key={i}>{cells.map((cell, j) => <td key={j}>{cell}</td>)}</tr>
          ))}
        </tbody>
        {footer ? <tfoot><tr><td colSpan={columns.length}>{footer}</td></tr></tfoot> : null}
      </table>
    </div>
  );
}

export function Field({ label, required = false, hint, error, children }: {
  label: string; required?: boolean; hint?: string; error?: string | null; children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}{required ? <em className="req">*</em> : null}</span>
      {children}
      {hint ? <span className="field-hint">{hint}</span> : null}
      {error ? <span className="field-error">{error}</span> : null}
    </label>
  );
}

export function Button({ kind = "primary", disabled = false, title, children }: {
  kind?: "primary" | "ghost" | "danger"; disabled?: boolean; title?: string; children: ReactNode;
}) {
  return (
    <button type="button" className={`btn btn-${kind}`} disabled={disabled} title={title}>
      {children}
    </button>
  );
}

export function EmptyState({ message }: { message: string }) {
  return <p className="empty">{message}</p>;
}

export function ConflictNote({ message }: { message?: string | null }) {
  if (!message) return null;
  return <p className="conflict" role="alert">{message}</p>;
}
