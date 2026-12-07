/**
 * Grading scale: GET the school's bands, PUT replace them wholesale
 * (assessment.periods.manage - the scale is an academic-output setting).
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { setGradingBands, type GradingBandInput } from "../../../../modules/assessment/report-card.ts";

export const GET = (request: Request) =>
  runTenantRoute(request, async (ctx) => {
    return jsonResponse(await prismaAdapter.listGradingBands(ctx.tenantId, ctx.schoolId));
  });

export const PUT = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const body = (await (req as Request).json()) as { bands?: GradingBandInput[] };
    return jsonResponse(await setGradingBands(ctx, prismaAdapter, Array.isArray(body.bands) ? body.bands : []));
  });
