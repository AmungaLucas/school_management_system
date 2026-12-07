/**
 * GET /api/exports/[type] - CSV downloads. type: class-list (needs
 * ?classGroupId), fee-statement (needs ?learnerId), ministry-emis,
 * ministry-knec. Answers text/csv with a Content-Disposition filename.
 */
import { runTenantRoute } from "../../../../lib/api.ts";
import { prismaAdapter } from "../../../../lib/api.ts";
import { classListCsv, feeStatementCsv, ministryEmisCsv, ministryKnecCsv } from "../../../../modules/exports/service.ts";

export const GET = (request: Request, { params }: { params: Promise<{ type: string }> }) =>
  runTenantRoute(request, async (ctx, req) => {
    const { type } = await params;
    const url = new URL((req as Request).url);
    const produced =
      type === "class-list"
        ? await classListCsv(ctx, prismaAdapter, { classGroupId: String(url.searchParams.get("classGroupId") ?? "") })
        : type === "fee-statement"
          ? await feeStatementCsv(ctx, prismaAdapter, { learnerId: String(url.searchParams.get("learnerId") ?? "") })
          : type === "ministry-emis"
            ? await ministryEmisCsv(ctx, prismaAdapter)
            : type === "ministry-knec"
              ? await ministryKnecCsv(ctx, prismaAdapter)
              : null;
    if (!produced) {
      return Response.json(
        { error: { code: "VALIDATION_FAILED", message: "Unknown export type (class-list | fee-statement | ministry-emis | ministry-knec)" } },
        { status: 422 },
      );
    }
    return new Response(produced.csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${produced.filename}"`,
      },
    });
  });
