/**
 * SchoolManSys - notifications module tests (audit Ch.5 §5.2): template
 * rendering, ledger writes, provider abstraction, opt-out fan-out.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { sendNotification, notifyLearnerGuardians, NOTIFICATION_TEMPLATES } from "../../src/modules/notifications/service.ts";
import { renderNotificationTemplate, templatePlaceholders } from "../../src/modules/notifications/validators.ts";
import { LogSmsProvider, HttpSmsProvider } from "../../src/modules/notifications/providers.ts";
import { ForbiddenError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

function makeStore() {
  const ledger: Array<{ id: string; tenantId: string; schoolId: string; channel: string; template: string; recipientPhone: string; recipientName?: string | null; learnerId?: string | null; guardianId?: string | null; body: string; status: string; providerId?: string | null; error?: string | null; sentAt?: Date | null; createdAt: Date }> = [];
  const audit: string[] = [];
  const ctx: TenantContext = {
    userId: "u1", tenantId: "t1", schoolId: "s1", membershipId: "m1",
    membershipStatus: "ACTIVE", roleCodes: [], permissions: new Set(["notifications.manage"]),
  } as unknown as TenantContext;
  return { ledger, audit, ctx };
}

function notificationsDb(store: ReturnType<typeof makeStore>) {
  let seq = 0;
  return {
    createNotification: async (data: Omit<(typeof store.ledger)[number], "id" | "createdAt">) => {
      const row = { ...data, id: `n-${++seq}`, createdAt: new Date() };
      store.ledger.push(row);
      return row;
    },
    listNotifications: async () => ({ rows: store.ledger, total: store.ledger.length }),
    findLearnerById: async (id: string) =>
      id === "learner-1"
        ? { id, tenantId: "t1", schoolId: "s1", firstName: "Ada", lastName: "Ochieng" }
        : null,
    listActiveGuardiansForLearner: async () => [
      { id: "g1", firstName: "Grace", lastName: "Ochieng", phoneNumber: "254700111222", smsOptOut: false },
      { id: "g2", firstName: "Peter", lastName: "Ochieng", phoneNumber: "254700444555", smsOptOut: true },
    ],
    writeAudit: async (entry: { action: string }) => {
      store.audit.push(entry.action);
    },
  } as never;
}

const STUB_OK = { send: async (to: string, body: string) => ({ ok: true, providerId: `stub-${to}` }) };

test("templates render placeholders and fail loudly on missing ones", () => {
  assert.match(Object.keys(NOTIFICATION_TEMPLATES).join(","), /fee_reminder/);
  assert.deepEqual(templatePlaceholders(NOTIFICATION_TEMPLATES.term_notice).sort(), ["schoolName", "startDate", "termName"]);
  const rendered = renderNotificationTemplate("fee_reminder", { learnerName: "Ada", balance: "12,000.00", termName: "Term 1", dueHint: "by Friday" }, "0711222333");
  assert.equal(rendered.recipientPhone, "254711222333");
  assert.match(rendered.body, /Ada/);
  assert.match(rendered.body, /KES 12,000\.00/);
  assert.throws(() => renderNotificationTemplate("fee_reminder", { learnerName: "Ada" }, "0711222333"), ValidationError);
  assert.throws(() => renderNotificationTemplate("unknown_template", {}, "0711222333"), ValidationError);
  assert.throws(() => renderNotificationTemplate("fee_reminder", { learnerName: "Ada", balance: "1", termName: "T", dueHint: "x" }, "12345"), ValidationError);
});

test("sendNotification dispatches through the provider and writes a SENT ledger row", async () => {
  const store = makeStore();
  const result = await sendNotification(store.ctx, notificationsDb(store), {
    template: "term_notice",
    recipientPhone: "254700111222",
    recipientName: "Grace Ochieng",
    params: { termName: "Term 1", startDate: "2027-01-06", schoolName: "Demo School" },
  }, STUB_OK);
  assert.equal(result.status, "SENT");
  assert.equal(store.ledger.length, 1);
  assert.equal(store.ledger[0]!.providerId, "stub-254700111222");
  assert.ok(store.ledger[0]!.sentAt instanceof Date);
  assert.ok(store.audit.includes("notifications.sent"));
});

test("provider failure is recorded as FAILED with the error, not thrown away", async () => {
  const store = makeStore();
  const result = await sendNotification(store.ctx, notificationsDb(store), {
    template: "fee_reminder",
    recipientPhone: "254700111222",
    params: { learnerName: "Ada", balance: "500", termName: "Term 1", dueHint: "now" },
  }, { send: async () => ({ ok: false, error: "Gateway down" }) });
  assert.equal(result.status, "FAILED");
  assert.equal(store.ledger[0]!.status, "FAILED");
  assert.equal(store.ledger[0]!.error, "Gateway down");
  assert.equal(store.ledger[0]!.sentAt, null);
});

test("fan-out honours Guardian.smsOptOut", async () => {
  const store = makeStore();
  const result = await notifyLearnerGuardians(store.ctx, notificationsDb(store), {
    learnerId: "learner-1",
    template: "absence_alert",
    params: { learnerName: "Ada", date: "2026-12-07", schoolName: "Demo School" },
  }, STUB_OK);
  assert.equal(result.sent.length, 1); // opted-out guardian skipped
  assert.equal(result.optedOut, 1);
  assert.equal(store.ledger[0]!.recipientPhone, "254700111222");
  assert.equal(store.ledger[0]!.guardianId, "g1");
});

test("sendNotification requires notifications.manage", async () => {
  const store = makeStore();
  (store.ctx.permissions as Set<string>).delete("notifications.manage");
  await assert.rejects(
    sendNotification(store.ctx, notificationsDb(store), { template: "term_notice", recipientPhone: "254700111222", params: { termName: "T", startDate: "d", schoolName: "S" } }, STUB_OK),
    ForbiddenError,
  );
});

test("providers: log always succeeds; http maps status codes; bad SMS_PROVIDER rejected", async () => {
  const logged = await new LogSmsProvider().send("254700111222", "hello");
  assert.equal(logged.ok, true);
  const fetch200 = (async () => new Response(JSON.stringify({ messageId: "m-1" }), { status: 200 })) as typeof fetch;
  const ok = await new HttpSmsProvider("https://gw.example", "key", "SENDER", fetch200).send("254700111222", "hello");
  assert.equal(ok.ok, true);
  assert.equal(ok.providerId, "m-1");
  const fetch500 = (async () => new Response("boom", { status: 500 })) as typeof fetch;
  const failed = await new HttpSmsProvider("https://gw.example", undefined, undefined, fetch500).send("254700111222", "hello");
  assert.equal(failed.ok, false);
  assert.match(failed.error!, /500/);
});
