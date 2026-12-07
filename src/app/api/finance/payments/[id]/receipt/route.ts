/** POST /api/finance/payments/[id]/receipt - issue a receipt (finance.receipts.issue). */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { issueReceipt } from "../../../../../../modules/billing/service.ts";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx) => {
    const { id } = await params;
    return jsonResponse(await issueReceipt(ctx, prismaAdapter, { paymentId: id }), 201);
  });
