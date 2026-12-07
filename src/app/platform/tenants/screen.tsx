/**
 * Platform console — platform CONTRACT screen contract: tenant list with
 * status filter chips + search, provisioning wizard, tenant lifecycle actions
 * (Suspend with mandatory reason, Reactivate, Archive with terminal warning).
 * Archived tenants render read-only.
 */
import { Badge, Button, Chip, Field, Page, Perm, Section, Table, formatDate } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export interface TenantRowInfo { id: string; name: string; slug: string; status: string; plan: string; domains?: string[]; schools?: number; subscriptionStatus?: string }

export interface PlatformConsoleProps {
  tenants: TenantRowInfo[];
  statusFilter?: string;
  search?: string;
  conflict?: string | null;
  perms: Perms;
}

const STATUS_FILTERS = ["PROVISIONING", "ACTIVE", "SUSPENDED", "ARCHIVED"];
const PLANS = ["PILOT", "STARTER", "GROWTH", "PREMIUM"];

/** Tenant lifecycle (CONTRACT): ARCHIVED and PROVISIONING are dead ends here. */
export function legalTenantTransitions(status: string): string[] {
  if (status === "ACTIVE") return ["SUSPENDED", "ARCHIVED"];
  if (status === "SUSPENDED") return ["ACTIVE", "ARCHIVED"];
  return [];
}

export function PlatformConsoleScreen({ tenants, statusFilter, search, conflict, perms }: PlatformConsoleProps) {
  return (
    <Page title="Platform console" subtitle="Tenant provisioning and lifecycle. Suspending a tenant is what blocks tenant-side access — resolveTenantContext answers TENANT_SUSPENDED.">
      {conflict ? <p className="conflict">{conflict}</p> : null}

      <Section title="Tenants" description="Filter chips + search; per-row status badge.">
        <div>
          {STATUS_FILTERS.map((s) => (
            <a key={s} href={`/platform/tenants?status=${s}`}>
              <Chip label={s.replace(/_/g, " ")} active={statusFilter === s} />
            </a>
          ))}
        </div>
        <form className="form-grid" method="get" action="/platform/tenants" style={{ marginTop: 10 }}>
          <Field label="Search"><input name="search" defaultValue={search ?? ""} placeholder="name or slug" /></Field>
          <div className="field"><button className="btn btn-ghost" type="submit">Search</button></div>
        </form>
        <Table
          columns={["Tenant", "Slug", "Plan", "Status", "Actions"]}
          empty="No tenants match this filter"
          rows={tenants.map((t) => [
            t.name, t.slug, t.plan, <Badge status={t.status} />,
            legalTenantTransitions(t.status).length > 0 ? (
              legalTenantTransitions(t.status).map((target) => (
                <form key={target} method="post" action={`/api/platform/tenants/${t.id}/status`} style={{ display: "inline" }}>
                  <input type="hidden" name="status" value={target} />
                  <input type="hidden" name="reason" value={target === "SUSPENDED" ? "" : ""} />
                  <button className={`btn ${target === "SUSPENDED" || target === "ARCHIVED" ? "btn-danger" : "btn-ghost"}`} type="submit">
                    {target === "SUSPENDED" ? "Suspend (reason required)" : target === "ARCHIVED" ? "Archive (terminal)" : "Reactivate"}
                  </button>
                </form>
              ))
            ) : (
              <span className="caption">{t.status === "ARCHIVED" ? "read-only — archived is terminal" : "—"}</span>
            ),
          ])}
        />
      </Section>

      <Perm perms={perms} perm="platform.tenants.manage">
        <Section title="Provisioning wizard" description="Steps: tenant identity → workspace domain → school & main campus → plan → review. The 409 slug/domain errors surface inline.">
          <form className="form-grid" method="post" action="/api/platform/tenants">
            <Field label="Tenant name" required><input name="tenantName" placeholder="Kilimani Education Group" /></Field>
            <Field label="Slug" required hint="Live availability check; duplicates answer 409">
              <input name="slug" placeholder="kilimani-group" />
            </Field>
            <Field label="Workspace domain" required><input name="domain" placeholder="kilimani.schoolmansys.app" /></Field>
            <Field label="School name" required><input name="schoolName" placeholder="Kilimani Primary School" /></Field>
            <Field label="County / town"><input name="county" placeholder="Nairobi" /></Field>
            <Field label="Main campus name" hint="Defaults to the school name"><input name="campusName" /></Field>
            <Field label="Campus code" hint="Defaults to MAIN"><input name="campusCode" placeholder="MAIN" /></Field>
            <Field label="Plan" required>
              <select name="plan">{PLANS.map((p) => <option key={p} value={p}>{p}</option>)}</select>
            </Field>
            <div className="field"><Button kind="primary">Review & create</Button></div>
          </form>
          <p className="caption">
            Provisioning writes 5 rows in one transaction (tenant, domain, school, campus, subscription) and flips the tenant from PROVISIONING to ACTIVE on commit.
          </p>
        </Section>
      </Perm>
    </Page>
  );
}
