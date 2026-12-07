/**
 * SchoolManSys - payments collection: list (GET) and record (POST) payments.
 * Per §4 every route resolves tenancy inside the handler; the guard codes are
 * finance.payments.view / finance.payments.record.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { listPayments, recordPayment } from "../../../../modules/billing/service.ts";

export const GET = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const url = new URL((req as Request).url);
    const page = Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1);
    return jsonResponse(
      await listPayments(ctx, prismaAdapter, {
        learnerId: url.searchParams.get("learnerId") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        method: url.searchParams.get("method") ?? undefined,
        page,
        pageSize: Math.min(100, Number(url.searchParams.get("pageSize") ?? "20") || 20),
      }),
    );
  });

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    return jsonResponse(await recordPayment(ctx, prismaAdapter, await (req as Request).json()), 201);
  });
