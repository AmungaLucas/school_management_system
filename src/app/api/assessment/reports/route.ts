/** GET /api/assessment/reports?learnerId&termId - one learner's term report card. */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { termReportCard } from "../../../../modules/assessment/report-card.ts";

export const GET = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const url = new URL((req as Request).url);
    return jsonResponse(
      await termReportCard(ctx, prismaAdapter, {
        learnerId: String(url.searchParams.get("learnerId") ?? ""),
        termId: String(url.searchParams.get("termId") ?? ""),
      }),
    );
  });
