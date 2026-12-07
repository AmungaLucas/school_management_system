/**
 * Team & access — identity CONTRACT screen contract: staff directory with
 * membership lifecycle actions (self-row disabled), invite dialog with the
 * token-shown-once warning, roles matrix, audit viewer.
 */
import { Badge, Button, Field, Page, Perm, Section, Table, formatDate } from "../../ui/kit.tsx";
import type { Perms } from "../../ui/kit.tsx";

export interface MembershipRowInfo {
  id: string; userId: string; userName: string; userEmail: string; roles: string[]; status: string; isSelf: boolean;
}
export interface InvitationRowInfo { id: string; email: string; type: string; status: string; expiresAt: string }
export interface AuditRowInfo { id: string; action: string; entityType: string; entityId?: string | null; actorUserId?: string | null; createdAt: string }
export interface RoleOption { id: string; code: string; name: string }

export interface TeamDirectoryProps {
  memberships: MembershipRowInfo[];
  invitations: InvitationRowInfo[];
  auditRows: AuditRowInfo[];
  roles: RoleOption[];
  conflict?: string | null;
  perms: Perms;
}

const TRANSITIONS: Record<string, string[]> = {
  INVITED: ["ACTIVE", "REVOKED"],
  PENDING_ACTIVATION: ["ACTIVE", "REVOKED"],
  ACTIVE: ["SUSPENDED", "REVOKED"],
  SUSPENDED: ["ACTIVE", "REVOKED"],
};

/** Legal membership transitions (CONTRACT lifecycle); your own row is disabled. */
export function membershipActions(status: string, isSelf: boolean): Array<{ target: string; disabled: boolean }> {
  return (TRANSITIONS[status] ?? []).map((target) => ({ target, disabled: isSelf }));
}

export function TeamDirectoryScreen({ memberships, invitations, auditRows, roles, conflict, perms }: TeamDirectoryProps) {
  return (
    <Page title="Team & access" subtitle="Memberships, invitations and the audit trail — the audit viewer never writes audit rows.">
      {conflict ? <p className="conflict">{conflict}</p> : null}

      <Perm perms={perms} perm="identity.memberships.view">
        <Section title="Staff directory" description="Managing your own membership is refused by the service (409 “cannot manage your own membership”) — the self-row renders disabled.">
          <Table
            columns={["Name", "Email", "Roles", "Status", "Actions"]}
            empty="No memberships yet"
            rows={memberships.map((m) => [
              m.userName, m.userEmail,
              <span>{m.roles.map((r) => <span key={r} className="chip">{r}</span>)}</span>,
              <Badge status={m.status} />,
              <Perm perms={perms} perm="identity.memberships.manage">
                {membershipActions(m.status, m.isSelf).map((a) => (
                  <form key={a.target} method="post" action={`/api/identity/memberships/${m.id}/status`} style={{ display: "inline" }}>
                    <input type="hidden" name="status" value={a.target} />
                    <input type="hidden" name="__redirect" value="/team" />
                    <button className={`btn ${a.target === "REVOKED" ? "btn-danger" : "btn-ghost"}`} type="submit" disabled={a.disabled}>
                      {a.target === "ACTIVE" ? "Activate" : a.target}
                    </button>
                  </form>
                ))}
                {m.isSelf ? null : (
                  <form method="post" action="/api/identity/password-reset" style={{ display: "inline" }}>
                    <input type="hidden" name="userId" value={m.userId} />
                    <input type="hidden" name="__redirect" value="/team" />
                    <button className="btn btn-ghost" type="submit" title="Issue a one-hour password reset link">
                      Reset password
                    </button>
                  </form>
                )}
              </Perm>,
            ])}
          />
        </Section>
      </Perm>

      <Perm perms={perms} perm="identity.invitations.manage">
        <Section title="Invite" description="Raw token is shown ONCE after submit (sha256 stored) — never logged, never emailed again.">
          <form className="form-grid" method="post" action="/api/identity/invitations">
            <Field label="Type" required>
              <select name="type"><option value="STAFF">STAFF</option><option value="PARENT">PARENT</option></select>
            </Field>
            <Field label="Email" required><input name="email" type="email" placeholder="grace@kilimani.ac.ke" /></Field>
            <Field label="Role" required>
              <select name="roleId">{roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
            </Field>
            <Field label="Expires in (days)" hint="Expiry enforced at accept time"><input name="expiresInDays" inputMode="numeric" defaultValue="7" /></Field>
            <div className="field"><Button kind="primary">Send invitation</Button></div>
          </form>
          <p className="token-once">Works once — copy the token now; this screen will never show it again.</p>
          <Table
            columns={["Email", "Type", "Status", "Expires"]}
            empty="No pending invitations"
            rows={invitations.map((i) => [
              i.email, i.type, <Badge status={i.status} />, formatDate(i.expiresAt),
            ])}
          />
        </Section>
      </Perm>

      <Perm perms={perms} perm="identity.roles.manage">
        <Section title="Roles matrix" description="System roles only in MVP; removing SCHOOL_OWNER respects the last-owner rule.">
          <Table
            columns={["Member", "Assigned roles", "Add role"]}
            empty="No memberships"
            rows={memberships.map((m) => [
              m.userName,
              <span>{m.roles.map((r) => <span key={r} className="chip chip-active">{r}</span>)}</span>,
              <form method="post" action={`/api/identity/memberships/${m.id}/roles`}>
                <select name="roleId">{roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}</select>
                <button className="btn btn-ghost" type="submit">Assign</button>
              </form>,
            ])}
          />
        </Section>
      </Perm>

      <Perm perms={perms} perm="identity.audit.view">
        <Section title="Audit viewer" description="Tenant-scoped, newest first — filters by entity type / actor.">
          <Table
            columns={["When", "Action", "Entity", "Entity id", "Actor"]}
            empty="No audit rows"
            rows={auditRows.map((a) => [
              formatDate(a.createdAt), a.action, a.entityType, a.entityId ?? "—", a.actorUserId ?? "—",
            ])}
          />
        </Section>
      </Perm>
    </Page>
  );
}
