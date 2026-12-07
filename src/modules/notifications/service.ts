/**
 * SchoolManSys - notifications module (audit Ch.5 §5.2): the SMS-first
 * parent communication channel Kenyan schools actually use. Structure:
 *
 *   providers.ts  - SmsProvider abstraction (Log provider for development,
 *                   HTTP gateway provider for Africa's Talking-style APIs)
 *   validators.ts - template catalogue, placeholder rendering, phone checks
 *   service.ts    - sendNotification (ledger write + provider dispatch),
 *                   notifyLearnerGuardians (honours Guardian.smsOptOut),
 *                   fee-reminder and absence-alert helpers, ledger listing
 *
 * Every send writes a NotificationLedger row (template, rendered body,
 * recipient, provider id or error) so the school can prove what was sent.
 */
import { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { ValidationError, NotFoundError } from "../../lib/tenancy/errors.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";
import { renderNotificationTemplate, NOTIFICATION_TEMPLATES } from "./validators.ts";
import { getNotificationProvider, type SmsSendResult } from "./providers.ts";

export type NotificationChannel = "SMS" | "WHATSAPP";
export type NotificationStatus = "QUEUED" | "SENT" | "FAILED";

export interface NotificationRow {
  id: string;
  tenantId: string;
  schoolId: string;
  channel: NotificationChannel;
  template: string;
  recipientPhone: string;
  recipientName?: string | null;
  learnerId?: string | null;
  guardianId?: string | null;
  body: string;
  status: NotificationStatus;
  providerId?: string | null;
  error?: string | null;
  sentAt?: Date | null;
  createdAt: Date;
}

/** The persistence + provider seam (adapter implements with Prisma). */
export interface NotificationsDb {
  createNotification(data: Omit<NotificationRow, "id" | "createdAt">): Promise<NotificationRow>;
  listNotifications(where: { tenantId: string; template?: string; status?: string; learnerId?: string; skip: number; take: number }): Promise<{ rows: NotificationRow[]; total: number }>;
  findLearnerById(id: string): Promise<{ id: string; tenantId: string; schoolId: string; firstName: string; lastName: string } | null>;
  /** Active guardians of a learner (portal + notifications seam). */
  listActiveGuardiansForLearner(tenantId: string, learnerId: string): Promise<Array<{ id: string; firstName: string; lastName: string; phoneNumber: string; smsOptOut: boolean }>>;
  writeAudit(entry: { tenantId: string; actorUserId?: string | null; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown; ipAddress?: string; userAgent?: string }): Promise<void>;
}

export interface SendNotificationInput {
  template: string;
  recipientPhone: string;
  recipientName?: string;
  params?: Record<string, string | number>;
  learnerId?: string;
  guardianId?: string;
  channel?: NotificationChannel;
}

export interface SendNotificationResult {
  id: string;
  template: string;
  recipientPhone: string;
  body: string;
  status: NotificationStatus;
  providerId?: string | null;
  error?: string | null;
}

/** Send one notification: render the template, dispatch, write the ledger. */
export async function sendNotification(
  ctx: TenantContext,
  db: NotificationsDb,
  input: SendNotificationInput,
  providerOverride?: { send(to: string, body: string): Promise<SmsSendResult> },
): Promise<SendNotificationResult> {
  requirePermission(ctx, "notifications.manage");
  const rendered = renderNotificationTemplate(input.template, input.params ?? {}, input.recipientPhone);
  const channel: NotificationChannel = input.channel ?? "SMS";
  const provider = providerOverride ?? getNotificationProvider();

  let status: NotificationStatus = "FAILED";
  let providerId: string | null = null;
  let error: string | null = null;
  try {
    const sent = await provider.send(rendered.recipientPhone, rendered.body);
    status = sent.ok ? "SENT" : "FAILED";
    providerId = sent.providerId ?? null;
    error = sent.ok ? null : (sent.error ?? "Provider reported failure");
  } catch (err) {
    status = "FAILED";
    error = err instanceof Error ? err.message : "Provider threw";
  }

  const row = await db.createNotification({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    channel,
    template: rendered.template,
    recipientPhone: rendered.recipientPhone,
    recipientName: input.recipientName ?? null,
    learnerId: input.learnerId ?? null,
    guardianId: input.guardianId ?? null,
    body: rendered.body,
    status,
    providerId,
    error,
    sentAt: status === "SENT" ? new Date() : null,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "notifications.sent",
    entityType: "NotificationLedger",
    entityId: row.id,
    afterData: { template: row.template, recipientPhone: row.recipientPhone, status: row.status, learnerId: row.learnerId ?? null },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return {
    id: row.id,
    template: row.template,
    recipientPhone: row.recipientPhone,
    body: row.body,
    status: row.status,
    providerId: row.providerId,
    error: row.error,
  };
}

export interface NotifyGuardiansInput {
  learnerId: string;
  template: string;
  params?: Record<string, string | number>;
}

export interface NotifyGuardiansResult {
  learnerId: string;
  sent: SendNotificationResult[];
  optedOut: number;
}

/**
 * Send a notification to every ACTIVE guardian of a learner who has not opted
 * out of SMS. Fee reminders and absence alerts route through here so the
 * opt-out flag is honoured in one place.
 */
export async function notifyLearnerGuardians(
  ctx: TenantContext,
  db: NotificationsDb,
  input: NotifyGuardiansInput,
  providerOverride?: { send(to: string, body: string): Promise<SmsSendResult> },
): Promise<NotifyGuardiansResult> {
  requirePermission(ctx, "notifications.manage");
  const learner = await db.findLearnerById(input.learnerId);
  if (!learner || learner.tenantId !== ctx.tenantId) throw new NotFoundError("Learner");
  const guardians = await db.listActiveGuardiansForLearner(ctx.tenantId, input.learnerId);
  const sent: SendNotificationResult[] = [];
  let optedOut = 0;
  for (const g of guardians) {
    if (g.smsOptOut) {
      optedOut++;
      continue;
    }
    sent.push(await sendNotification(ctx, db, {
      template: input.template,
      recipientPhone: g.phoneNumber,
      recipientName: `${g.firstName} ${g.lastName}`,
      params: input.params,
      learnerId: input.learnerId,
      guardianId: g.id,
    }, providerOverride));
  }
  return { learnerId: input.learnerId, sent, optedOut };
}

export interface FeeReminderInput {
  learnerId: string;
  balance: number;
  termName: string;
  dueHint?: string;
}

/** Fee reminder template pre-fill (the highest-volume school message). */
export function feeReminderParams(input: FeeReminderInput): Record<string, string> {
  return {
    learnerName: "",
    balance: input.balance.toLocaleString("en-KE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    termName: input.termName,
    dueHint: input.dueHint ?? "by the end of this month",
  };
}

export { NOTIFICATION_TEMPLATES };
