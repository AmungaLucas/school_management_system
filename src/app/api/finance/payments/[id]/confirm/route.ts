/** POST /api/finance/payments/[id]/confirm - finance.payments.record. */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { confirmPayment } from "../../../../../../modules/billing/service.ts";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx) => {
    const { id } = await params;
    return jsonResponse(await confirmPayment(ctx, prismaAdapter, id));
  });
