/**
 * Admissions conversion (route-handlers.md §3). Requires
 * admissions.applications.decide AND learners.create — the service
 * enforces both and converts through the real learners module.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { convertApplication } from "../../../../../../modules/admissions/service.ts";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx) => {
    const { id } = await params;
    return jsonResponse(await convertApplication(ctx, prismaAdapter, id), 201);
  });
