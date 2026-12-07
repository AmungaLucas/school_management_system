/**
 * Notifications: GET the ledger (notifications.manage), POST send one or
 * fan out to a learner's guardians (opt-out honoured). The provider comes
 * from env (SMS_PROVIDER=log|http); the ledger row records the outcome.
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../lib/api.ts";
import { sendNotification, notifyLearnerGuardians } from "../../../modules/notifications/service.ts";

export const GET = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const url = new URL((req as Request).url);
    return jsonResponse(
      await prismaAdapter.listNotifications({
        tenantId: ctx.tenantId,
        template: url.searchParams.get("template") ?? undefined,
        status: url.searchParams.get("status") ?? undefined,
        learnerId: url.searchParams.get("learnerId") ?? undefined,
        skip: (Math.max(1, Number(url.searchParams.get("page") ?? "1") || 1) - 1) * 20,
        take: 20,
      }),
    );
  });

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const body = (await (req as Request).json()) as {
      template?: string;
      recipientPhone?: string;
      recipientName?: string;
      params?: Record<string, string | number>;
      learnerId?: string;
      fanOutToGuardians?: boolean;
    };
    if (body.fanOutToGuardians && body.learnerId && body.template) {
      return jsonResponse(
        await notifyLearnerGuardians(ctx, prismaAdapter, { learnerId: body.learnerId, template: body.template, params: body.params }),
        201,
      );
    }
    return jsonResponse(
      await sendNotification(ctx, prismaAdapter, {
        template: String(body.template ?? ""),
        recipientPhone: String(body.recipientPhone ?? ""),
        recipientName: body.recipientName,
        params: body.params,
        learnerId: body.learnerId,
      }),
      201,
    );
  });
