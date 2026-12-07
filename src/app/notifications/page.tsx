/**
 * Notifications screen (audit Ch.5 §5.2 P1): send SMS (fee reminders, absence
 * alerts, payment confirmations, term notices) and inspect the ledger - the
 * compliance record of every message the school sent.
 */
import { getTenantContext } from "../../lib/tenancy/tenant-context.ts";
import { prismaAdapter } from "../../lib/api.ts";
import { Page, Section, Table, Badge, formatDate, hasPerm } from "../../ui/kit.tsx";
import { NotificationSendForm } from "./send-form.tsx";
import { ForbiddenCard } from "../forbidden.tsx";

export const dynamic = "force-dynamic";

export default async function NotificationsPage() {
  const ctx = await getTenantContext();
  if (!hasPerm(ctx.permissions, "notifications.manage")) return <ForbiddenCard what="the notifications screen" />;

  const ledger = await prismaAdapter.listNotifications({ tenantId: ctx.tenantId, skip: 0, take: 50 });

  return (
    <Page
      title="Parent notifications"
      subtitle="SMS is the channel Kenyan parents actually read. Every message is logged here with its provider outcome."
    >
      <Section title="Send a message">
        <NotificationSendForm />
        <p className="hint">
          Provider: set SMS_PROVIDER=http with SMS_GATEWAY_URL in production; until then messages are logged and
          recorded as SENT (log provider).
        </p>
      </Section>
      <Section title={`Notification ledger (latest ${ledger.rows.length})`}>
        <Table
          columns={["Sent", "Template", "Recipient", "Learner", "Status", "Provider"]}
          empty="No notifications sent yet."
          rows={ledger.rows.map((n) => [
            formatDate(n.sentAt ?? n.createdAt),
            n.template,
            `${n.recipientPhone}${n.recipientName ? ` (${n.recipientName})` : ""}`,
            n.learnerId ?? "—",
            <Badge key={n.id} status={n.status} />,
            n.providerId ?? n.error ?? "—",
          ])}
        />
      </Section>
    </Page>
  );
}
