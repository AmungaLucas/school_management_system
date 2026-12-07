/**
 * Learners collection (route-handlers.md §3). Tenant from routing signals,
 * session via Auth.js, every query scoped by the resolved context.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../lib/api.ts";
import { registerLearner, listLearners } from "../../../modules/learners/service.ts";

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    return jsonResponse(await registerLearner(ctx, prismaAdapter, await (req as Request).json()), 201);
  });

export const GET = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const q = new URL((req as Request).url).searchParams;
    return jsonResponse(
      await listLearners(ctx, prismaAdapter, {
        status: q.get("status") ?? undefined,
        classGroupId: q.get("classGroupId") ?? undefined,
        search: q.get("search") ?? undefined,
        page: Number(q.get("page") ?? 1),
        pageSize: Number(q.get("pageSize") ?? 20),
      }),
    );
  });
