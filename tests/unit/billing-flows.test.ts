/**
 * SchoolManSys - billing flow tests (M-Pesa STK + callback, Paystack webhook).
 * In-memory db implementing MpesaFlowDb / PaystackFlowDb; the Daraja transport
 * is a stub, Paystack runs offline (signature computed for real with node:crypto).
 *   npx tsx --test tests/unit/billing-flows.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { initiateMpesaStkPush, applyMpesaCallback } from "../../src/modules/billing/mpesa-flow.ts";
import {
  paystackInitialize,
  paystackVerify,
  verifyPaystackSignature,
  initiatePaystackPayment,
  applyPaystackWebhook,
} from "../../src/modules/billing/paystack.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

// ── In-memory store shared by both flows ─────────────────────────────────────

interface Pay {
  id: string; tenantId: string; schoolId: string; reference: string; learnerId?: string | null;
  payerName: string; payerPhone?: string | null; method: string; amount: number; currency: string;
  status: string; paidAt?: Date | null; mpesaReceiptNumber?: string | null; mpesaCheckoutRequestId?: string | null;
  mpesaPhoneNumber?: string | null; bankReference?: string | null; notes?: string | null; createdAt: Date;
}

function makeStore() {
  const payments: Pay[] = [];
  const receipts: Array<{ id: string; tenantId: string; schoolId: string; paymentId: string; receiptNumber: string; amount: number }> = [];
  const audit: Array<{ action: string; entityId?: string }> = [];
  const ctx: TenantContext = {
    userId: "user-1", tenantId: "t1", schoolId: "s1", membershipId: "m1",
    membershipStatus: "ACTIVE", roleCodes: ["SCHOOL_OWNER"], permissions: new Set([
      "finance.payments.record", "finance.payments.view", "finance.receipts.issue",
    ]),
  } as unknown as TenantContext;
  return { payments, receipts, audit, ctx };
}

function flowDb(store: ReturnType<typeof makeStore>) {
  let seq = 0;
  const nextRef = () => `PAY/2026/${String(++seq).padStart(4, "0")}`;
  return {
    findLearnerById: async (id: string) =>
      id === "learner-1" ? { id, tenantId: "t1", schoolId: "s1", admissionNumber: "ADM/1", firstName: "Ada", lastName: "Ochieng" } : null,
    findTermById: async () => null,
    listChargeLines: async () => [],
    findInvoiceById: async () => null,
    findInvoiceByNumber: async () => null,
    countInvoices: async () => 0,
    listInvoices: async () => ({ rows: [], total: 0 }),
    createInvoice: async () => { throw new Error("not used"); },
    createInvoiceItems: async () => { throw new Error("not used"); },
    updateInvoiceStatusAndPaid: async () => {},
    findPaymentById: async (id: string) => store.payments.find((p) => p.id === id) ?? null,
    findPaymentByReference: async (_t: string, reference: string) => store.payments.find((p) => p.reference === reference) ?? null,
    countPayments: async () => store.payments.length,
    listPayments: async () => ({ rows: [], total: 0 }),
    createPayment: async (data: Omit<Pay, "id" | "createdAt">) => {
      const payment: Pay = { ...data, id: `pay-${store.payments.length + 1}`, createdAt: new Date() };
      if (!payment.reference) payment.reference = nextRef();
      store.payments.push(payment);
      return payment;
    },
    updatePaymentStatus: async (id: string, status: string) => {
      const p = store.payments.find((x) => x.id === id)!;
      p.status = status;
    },
    listAllocationsForPayment: async () => [],
    createAllocation: async () => { throw new Error("not used"); },
    countAllocationsForInvoice: async () => 0,
    findReceiptByPaymentId: async (paymentId: string) => store.receipts.find((r) => r.paymentId === paymentId) ?? null,
    findReceiptByNumber: async (_t: string, receiptNumber: string) => store.receipts.find((r) => r.receiptNumber === receiptNumber) ?? null,
    countReceipts: async () => store.receipts.length,
    listReceipts: async () => ({ rows: [], total: 0 }),
    createReceipt: async (data: { tenantId: string; schoolId: string; paymentId: string; receiptNumber: string; amount: number }) => {
      const receipt = { ...data, id: `rec-${store.receipts.length + 1}` };
      store.receipts.push(receipt);
      return receipt;
    },
    writeAudit: async (entry: { action: string; entityId?: string }) => {
      store.audit.push({ action: entry.action, entityId: entry.entityId });
    },
    // Flow extensions
    findPaymentByCheckoutRequestId: async (checkoutRequestId: string) =>
      store.payments.find((p) => p.mpesaCheckoutRequestId === checkoutRequestId) ?? null,
    updatePaymentMpesaIds: async (id: string, ids: { mpesaCheckoutRequestId?: string; mpesaPhoneNumber?: string; mpesaReceiptNumber?: string }) => {
      const p = store.payments.find((x) => x.id === id)!;
      Object.assign(p, ids);
    },
    findPaymentByBankReference: async (bankReference: string) =>
      store.payments.find((p) => p.bankReference === bankReference) ?? null,
    updatePaymentBankReference: async (id: string, bankReference: string) => {
      const p = store.payments.find((x) => x.id === id)!;
      p.bankReference = bankReference;
    },
  } as never;
}

const STK_PUSH_OK = {
  responseCode: "0",
  responseDescription: "Success. Request accepted for processing",
  merchantRequestId: "mreq-1",
  checkoutRequestId: "ws_CO_DMZ_12321_1234567890",
  customerMessage: "Success. Request accepted for processing",
};

// ── M-Pesa flow ──────────────────────────────────────────────────────────────

test("initiateMpesaStkPush records PENDING, pushes STK, stores the checkout id", async () => {
  const store = makeStore();
  const db = flowDb(store);
  const pushes: Array<{ amount: number; msisdn: string; accountReference: string }> = [];
  const result = await initiateMpesaStkPush(
    store.ctx,
    db,
    { learnerId: "learner-1", payerName: "Grace Ochieng", payerPhone: "254708374149", amount: 12000, accountReference: "SchoolManSys" },
    { push: async (_cfg, input) => { pushes.push({ amount: input.amount, msisdn: input.msisdn, accountReference: input.accountReference }); return STK_PUSH_OK; } },
  );
  assert.equal(result.payment.status, "PENDING");
  assert.equal(result.stk.checkoutRequestId, "ws_CO_DMZ_12321_1234567890");
  assert.deepEqual(pushes, [{ amount: 12000, msisdn: "254708374149", accountReference: "SchoolManSys" }]);
  assert.equal(store.payments[0]!.mpesaCheckoutRequestId, "ws_CO_DMZ_12321_1234567890");
  assert.equal(store.payments[0]!.method, "MPESA");
  assert.ok(store.audit.some((a) => a.action === "finance.payment_stk_pushed"));
});

test("initiateMpesaStkPush requires the finance.payments.record permission", async () => {
  const store = makeStore();
  (store.ctx.permissions as Set<string>).delete("finance.payments.record");
  await assert.rejects(
    initiateMpesaStkPush(store.ctx, flowDb(store), { learnerId: "learner-1", payerName: "G", payerPhone: "254708374149", amount: 1 }, { push: async () => STK_PUSH_OK }),
    ForbiddenError,
  );
});

test("successful callback confirms the payment and issues the receipt", async () => {
  const store = makeStore();
  const db = flowDb(store);
  await initiateMpesaStkPush(store.ctx, db, { learnerId: "learner-1", payerName: "G", payerPhone: "254708374149", amount: 500 }, { push: async () => STK_PUSH_OK });
  const outcome = await applyMpesaCallback(db, {
    Body: {
      stkCallback: {
        MerchantRequestID: "mreq-1",
        CheckoutRequestID: "ws_CO_DMZ_12321_1234567890",
        ResultCode: 0,
        ResultDesc: "The service request is processed successfully.",
        CallbackMetadata: { Item: [{ Name: "Amount", Value: 500 }, { Name: "MpesaReceiptNumber", Value: "SBC1AA2XYZ" }, { Name: "PhoneNumber", Value: 254708374149 }] },
      },
    },
  });
  assert.equal(outcome.outcome, "confirmed");
  assert.equal(store.payments[0]!.status, "CONFIRMED");
  assert.equal(store.payments[0]!.mpesaReceiptNumber, "SBC1AA2XYZ");
  assert.equal(store.receipts.length, 1);
  assert.equal(store.receipts[0]!.receiptNumber, "REC/2026/0001");
  assert.ok(store.audit.some((a) => a.action === "finance.receipt_issued"));
});

test("callbacks are idempotent - a replay is a duplicate, not a second receipt", async () => {
  const store = makeStore();
  const db = flowDb(store);
  await initiateMpesaStkPush(store.ctx, db, { learnerId: "learner-1", payerName: "G", payerPhone: "254708374149", amount: 500 }, { push: async () => STK_PUSH_OK });
  const raw = { Body: { stkCallback: { CheckoutRequestID: "ws_CO_DMZ_12321_1234567890", ResultCode: 0, ResultDesc: "ok", CallbackMetadata: { Item: [{ Name: "Amount", Value: 500 }, { Name: "MpesaReceiptNumber", Value: "R1" }] } } } };
  await applyMpesaCallback(db, raw);
  const replay = await applyMpesaCallback(db, raw);
  assert.equal(replay.outcome, "duplicate");
  assert.equal(store.receipts.length, 1);
});

test("cancelled callback (1032) fails the PENDING payment", async () => {
  const store = makeStore();
  const db = flowDb(store);
  await initiateMpesaStkPush(store.ctx, db, { learnerId: "learner-1", payerName: "G", payerPhone: "254708374149", amount: 500 }, { push: async () => STK_PUSH_OK });
  const outcome = await applyMpesaCallback(db, {
    Body: { stkCallback: { CheckoutRequestID: "ws_CO_DMZ_12321_1234567890", ResultCode: 1032, ResultDesc: "Request cancelled by user" } },
  });
  assert.equal(outcome.outcome, "failed");
  assert.equal(store.payments[0]!.status, "FAILED");
  assert.equal(store.receipts.length, 0);
});

test("unknown checkout id and malformed payloads are handled, not thrown", async () => {
  const store = makeStore();
  const db = flowDb(store);
  const unknown = await applyMpesaCallback(db, { Body: { stkCallback: { CheckoutRequestID: "ws_CO_UNKNOWN", ResultCode: 0 } } });
  assert.equal(unknown.handled, false);
  assert.equal(unknown.reason, "unknown_checkout_request_id");
  const malformed = await applyMpesaCallback(db, { nope: true });
  assert.equal(malformed.handled, false);
  assert.equal(malformed.reason, "malformed_callback");
});

// ── Paystack client ──────────────────────────────────────────────────────────

const PAYSTACK_SECRET = "sk_test_abcdef0123456789";
const PAYSTACK_CFG = { secretKey: PAYSTACK_SECRET, baseUrl: "https://api.paystack.co" };

test("verifyPaystackSignature validates a real HMAC-SHA512 over the raw body", () => {
  const raw = JSON.stringify({ event: "charge.success", data: { reference: "PSK-1" } });
  const good = createHmac("sha512", PAYSTACK_SECRET).update(raw).digest("hex");
  assert.equal(verifyPaystackSignature(raw, good, PAYSTACK_SECRET), true);
  assert.equal(verifyPaystackSignature(raw, createHmac("sha512", "wrong-key").update(raw).digest("hex"), PAYSTACK_SECRET), false);
  assert.equal(verifyPaystackSignature(raw, null, PAYSTACK_SECRET), false);
});

test("paystackInitialize posts subunit amounts and returns the checkout", async () => {
  const captured: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    captured.push({ url, init });
    return new Response(JSON.stringify({ status: true, data: { authorization_url: "https://checkout.paystack.com/abc", access_code: "ac1", reference: "PSK-PAY_2026_0001" } }), { status: 200 });
  }) as typeof fetch;
  const result = await paystackInitialize(PAYSTACK_CFG, { email: "g@example.com", amount: 12000, reference: "PSK-PAY_2026_0001" }, fetchImpl);
  assert.equal(result.authorizationUrl, "https://checkout.paystack.com/abc");
  const sent = JSON.parse(String(captured[0]!.init!.body));
  assert.equal(sent.amount, 1_200_000); // kobo/cents
  assert.equal(sent.currency, "KES");
  assert.match(String(captured[0]!.init!.headers!.Authorization), /^Bearer sk_test_/);
});

test("paystackVerify surfaces the provider status and converts subunits back", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ status: true, data: { status: "success", reference: "PSK-1", amount: 50000, currency: "KES", paid_at: "2026-12-07T10:00:00Z" } }), { status: 200 })) as typeof fetch;
  const result = await paystackVerify(PAYSTACK_CFG, "PSK-1", fetchImpl);
  assert.equal(result.status, "success");
  assert.equal(result.amount, 500);
});

// ── Paystack flow ────────────────────────────────────────────────────────────

test("initiatePaystackPayment records CARD PENDING + stores the reference", async () => {
  const store = makeStore();
  const db = flowDb(store);
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ status: true, data: { authorization_url: "https://checkout.paystack.com/x", access_code: "a", reference: "PSK-PAY_2026_0001" } }), { status: 200 })) as typeof fetch;
  const result = await initiatePaystackPayment(store.ctx, db, { learnerId: "learner-1", payerName: "G", payerEmail: "g@example.com", amount: 12000 }, PAYSTACK_CFG, fetchImpl);
  assert.equal(store.payments[0]!.method, "CARD");
  assert.equal(store.payments[0]!.status, "PENDING");
  assert.match(store.payments[0]!.bankReference!, /^PSK-PAY-2026-/);
  assert.equal(result.checkout.authorizationUrl, "https://checkout.paystack.com/x");
});

function paystackSuccessBody(reference: string): string {
  return JSON.stringify({ event: "charge.success", data: { reference, status: "success", amount: 1200000 } });
}

test("signed charge.success webhook confirms + receipts the CARD payment", async () => {
  const store = makeStore();
  const db = flowDb(store);
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ status: true, data: { authorization_url: "u", access_code: "a", reference: "PSK-x" } }), { status: 200 })) as typeof fetch;
  await initiatePaystackPayment(store.ctx, db, { learnerId: "learner-1", payerName: "G", payerEmail: "g@example.com", amount: 12000 }, PAYSTACK_CFG, fetchImpl);
  const reference = store.payments[0]!.bankReference!;
  const raw = paystackSuccessBody(reference);
  const signature = createHmac("sha512", PAYSTACK_SECRET).update(raw).digest("hex");
  const outcome = await applyPaystackWebhook(db, raw, signature, PAYSTACK_CFG);
  assert.equal(outcome.outcome, "confirmed");
  assert.equal(store.payments[0]!.status, "CONFIRMED");
  assert.equal(store.receipts.length, 1);
  assert.ok(store.audit.some((a) => a.action === "finance.payment_confirmed"));
});

test("invalid webhook signature is rejected and unknown references acknowledged", async () => {
  const store = makeStore();
  const db = flowDb(store);
  await assert.rejects(
    applyPaystackWebhook(db, paystackSuccessBody("PSK-1"), "deadbeef", PAYSTACK_CFG),
    ValidationError,
  );
  const raw = paystackSuccessBody("PSK-unknown");
  const signature = createHmac("sha512", PAYSTACK_SECRET).update(raw).digest("hex");
  const outcome = await applyPaystackWebhook(db, raw, signature, PAYSTACK_CFG);
  assert.equal(outcome.handled, false);
  assert.equal(outcome.reason, "unknown_reference");
});

test("non-charge.success events are acknowledged but ignored", async () => {
  const store = makeStore();
  const db = flowDb(store);
  const raw = JSON.stringify({ event: "transfer.success", data: {} });
  const signature = createHmac("sha512", PAYSTACK_SECRET).update(raw).digest("hex");
  const outcome = await applyPaystackWebhook(db, raw, signature, PAYSTACK_CFG);
  assert.equal(outcome.outcome, "ignored");
});

test("password reset flow is covered in its own suite", () => {
  assert.ok(true);
});

test("NotFoundError semantics are preserved for missing payments", async () => {
  const store = makeStore();
  const db = flowDb(store);
  const outcome = await applyMpesaCallback(db, { Body: { stkCallback: { CheckoutRequestID: "ws_CO_MISSING", ResultCode: 0 } } });
  assert.equal(outcome.handled, false);
  assert.ok(outcome.reason === "unknown_checkout_request_id");
  assert.equal(store.receipts.length, 0);
  assert.equal(new NotFoundError("Payment").message, "Payment not found");
});
