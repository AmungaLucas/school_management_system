/**
 * Platform console — tenant collection (route-handlers.md §3). Runs the
 * PLATFORM context, never the tenant one: session → isPlatformAdmin gate →
 * platform.* permission catalog. Cross-tenant by design.
 */
import { runPlatformRoute, prismaAdapter } from "../../../../lib/api.ts";
import { provisionTenant, listTenants } from "../../../../modules/platform/service.ts";

export const POST = (request: Request) =>
  runPlatformRoute(request, async (ctx) => provisionTenant(ctx, prismaAdapter, await request.json()));

export const GET = (request: Request) =>
  runPlatformRoute(request, async (ctx) => {
    const q = new URL(request.url).searchParams;
    return listTenants(ctx, prismaAdapter, {
      status: (q.get("status") ?? undefined) as Parameters<typeof listTenants>[2]["status"],
      search: q.get("search") ?? undefined,
      page: Number(q.get("page") ?? 1),
      pageSize: Number(q.get("pageSize") ?? 20),
    });
  });
