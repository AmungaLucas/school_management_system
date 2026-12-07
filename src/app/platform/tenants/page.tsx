/**
 * /platform/tenants — PlatformConsoleScreen loader (reference server page).
 * Platform routes resolve the PLATFORM context, NOT the tenant context.
 */
import { getPlatformContext } from "../../../modules/platform/context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { listTenants } from "../../../modules/platform/service.ts";
import { PlatformConsoleScreen, type TenantRowInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export default async function PlatformTenantsPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getPlatformContext();
  const sp = await searchParams;

  const result = await listTenants(ctx, adapter, {
    status: sp.status as never,
    search: sp.search,
    page: 1,
    pageSize: 50,
  });
  const tenants: TenantRowInfo[] = (result.rows as unknown as Record<string, unknown>[]).map((r) => ({
    id: S(r.id), name: S(r.name), slug: S(r.slug), status: S(r.status),
    plan: S(r.plan) || "—",
  }));

  return (
    <PlatformConsoleScreen
      tenants={tenants}
      statusFilter={sp.status}
      search={sp.search}
      conflict={sp.conflict ?? null}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
