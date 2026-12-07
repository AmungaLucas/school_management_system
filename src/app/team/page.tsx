/** /team — TeamDirectoryScreen loader (reference server page). */
import { getTenantContext } from "../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../adapters/prisma-adapter.ts";
import { prisma } from "../../lib/prisma.ts";
import { listAuditTrail, listMemberships } from "../../modules/identity/service.ts";
import { TeamDirectoryScreen, type AuditRowInfo, type InvitationRowInfo, type MembershipRowInfo, type RoleOption } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Ns = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

export default async function TeamPage() {
  const ctx = await getTenantContext();

  const membershipRows = (await listMemberships(ctx, adapter, { page: 1, pageSize: 50 })).rows;
  const memberships: MembershipRowInfo[] = (membershipRows as Record<string, unknown>[]).map((r) => {
    const rolesRaw = r.roles;
    return {
      id: S(r.id),
      userName: S(r.userName) || S((r.user as Record<string, unknown> | undefined)?.fullName) || S(r.userEmail),
      userEmail: S(r.userEmail) || S((r.user as Record<string, unknown> | undefined)?.email),
      roles: Array.isArray(rolesRaw) ? rolesRaw.map((x) => String(typeof x === "object" && x !== null ? (x as Record<string, unknown>).code ?? (x as Record<string, unknown>).name : x)) : [],
      status: S(r.status),
      isSelf: S(r.userId) === ctx.userId || Boolean(r.isSelf),
    };
  });

  const invitationRows = await adapter.listInvitations(ctx.tenantId, "PENDING");
  const invitations: InvitationRowInfo[] = invitationRows.map((r) => ({
    id: r.id, email: r.email, type: String(r.type), status: String(r.status),
    expiresAt: r.expiresAt instanceof Date ? r.expiresAt.toISOString() : String(r.expiresAt),
  }));

  const roles: RoleOption[] = (await adapter.listRoles()).map((r) => ({ id: r.id, code: r.code, name: r.name }));

  const auditRowsData = (await listAuditTrail(ctx, adapter, { page: 1, pageSize: 20 })).rows;
  const auditRows: AuditRowInfo[] = (auditRowsData as Record<string, unknown>[]).map((r) => ({
    id: S(r.id), action: S(r.action), entityType: S(r.entityType), entityId: Ns(r.entityId),
    actorUserId: Ns(r.actorUserId),
    createdAt: r.createdAt instanceof Date ? r.createdAt.toISOString() : S(r.createdAt),
  }));

  return (
    <TeamDirectoryScreen
      memberships={memberships}
      invitations={invitations}
      auditRows={auditRows}
      roles={roles}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
