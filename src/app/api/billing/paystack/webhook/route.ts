/**
 * SchoolManSys - PUBLIC Paystack webhook (Paystack → app). Pre-auth by design;
 * the HMAC-SHA512 signature over the RAW body (Paystack's documented scheme)
 * is the authenticity check - a valid signature without a matching payment is
 * acknowledged, an invalid signature is a 401 envelope.
 */
import { applyPaystackWebhook, paystackConfigFromEnv } from "../../../../../modules/billing/paystack.ts";
import { prismaAdapter } from "../../../../../lib/api.ts";
import { enforceRateLimit } from "../../../../../lib/rate-limit.ts";

export const POST = async (request: Request): Promise<Response> => {
  enforceRateLimit(request, "paystack-webhook", { limit: 60, windowMs: 60_000 });
  const rawBody = await request.text();
  const signature = request.headers.get("x-paystack-signature");
  const cfg = paystackConfigFromEnv();
  try {
    const outcome = await applyPaystackWebhook(prismaAdapter, rawBody, signature, cfg);
    return Response.json({ status: "accepted", outcome }, { status: 200 });
  } catch (err) {
    // Invalid signature is the only hard failure - answer 401 so Paystack
    // flags the endpoint, but never leak internals.
    return Response.json(
      { error: { code: "INVALID_SIGNATURE", message: "Webhook signature verification failed" } },
      { status: 401 },
    );
  }
};
