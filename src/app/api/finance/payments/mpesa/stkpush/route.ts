/**
 * POST /api/finance/payments/mpesa/stkpush - record a PENDING MPESA payment
 * and fire the signed Daraja STK push (finance.payments.record). The payment
 * stays PENDING until Safaricom's callback confirms it; the response carries
 * the checkout id so the payer prompt can be traced.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { initiateMpesaStkPush } from "../../../../../../modules/billing/mpesa-flow.ts";

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    return jsonResponse(await initiateMpesaStkPush(ctx, prismaAdapter, await (req as Request).json()), 201);
  });
