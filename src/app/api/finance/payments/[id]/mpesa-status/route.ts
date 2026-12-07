/**
 * POST /api/finance/payments/[id]/mpesa-status - STK query diagnostic for a
 * payment pushed to M-Pesa (finance.payments.view). Shows the provider-side
 * state without waiting for the callback.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { queryMpesaPaymentStatus } from "../../../../../../modules/billing/mpesa-flow.ts";

export const GET = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx) => {
    const { id } = await params;
    return jsonResponse(await queryMpesaPaymentStatus(ctx, prismaAdapter, id));
  });
