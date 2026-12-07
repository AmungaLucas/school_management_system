/**
 * Register taking (route-handlers.md §3). Next 15: params is a Promise;
 * the id closes over before the handler runs.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { takeRegister } from "../../../../../../modules/attendance/service.ts";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx, req) => {
    const { id } = await params;
    return jsonResponse(
      await takeRegister(ctx, prismaAdapter, { sessionId: id, ...(await (req as Request).json()) }),
    );
  });
