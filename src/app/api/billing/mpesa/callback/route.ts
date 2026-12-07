/**
 * SchoolManSys - PUBLIC M-Pesa STK callback (Safaricom → app). Pre-auth by
 * design: Safaricom's servers cannot hold a session, so the tenant is derived
 * from the payment row found by the globally-unique checkout id. The handler
 * verifies nothing about the caller beyond payload shape - the payment state
 * machine stays the integrity boundary (only PENDING payments confirm, and
 * only via a valid callback for THEIR checkout id).
 *
 * Always answers 200 quickly (Safaricom retries non-2xx aggressively);
 * outcomes are recorded in the response body for observability.
 *
 * Rate limit: 60/min/IP (generous - real callbacks are low-volume, but a
 * misconfigured merchant account must not wedge the process).
 */
import { applyMpesaCallback } from "../../../../../modules/billing/mpesa-flow.ts";
import { prismaAdapter } from "../../../../../lib/api.ts";
import { enforceRateLimit } from "../../../../../lib/rate-limit.ts";

export const POST = async (request: Request): Promise<Response> => {
  enforceRateLimit(request, "mpesa-callback", { limit: 60, windowMs: 60_000 });
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return Response.json({ ResultCode: 0, ResultDesc: "Accepted (no body)" }, { status: 200 });
  }
  const outcome = await applyMpesaCallback(prismaAdapter, raw);
  return Response.json({ ResultCode: 0, ResultDesc: "Accepted", outcome }, { status: 200 });
};
