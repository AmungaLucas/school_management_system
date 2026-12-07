/**
 * Payment allocation (route-handlers.md §3). Over-allocation and
 * unconfirmed-payment attempts surface as 409 CONFLICT envelopes.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../../../lib/api.ts";
import { allocatePayment } from "../../../../../../modules/billing/service.ts";

export const POST = (request: Request, { params }: { params: Promise<{ id: string }> }) =>
  runTenantRoute(request, async (ctx, req) => {
    const { id } = await params;
    return jsonResponse(
      await allocatePayment(ctx, prismaAdapter, { paymentId: id, ...(await (req as Request).json()) }),
    );
  });
