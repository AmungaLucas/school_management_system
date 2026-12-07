/**
 * SchoolManSys - M-Pesa STK push flow (billing): links the Daraja driver to
 * the billing service state machine. Two entry points:
 *
 *   initiateMpesaStkPush(ctx, db, input)  - staff action: record a PENDING
 *     MPESA payment, fire the signed STK push and store the checkout ids on
 *     the payment row (mpesaCheckoutRequestId / mpesaPhoneNumber).
 *   applyMpesaCallback(db, raw)           - PUBLIC pre-auth action: Safaricom
 *     POSTs the STK result to /api/billing/mpesa/callback; the raw payload is
 *     parsed (parseStkCallback), the payment is looked up by checkout id and
 *     driven PENDING → CONFIRMED (with the M-Pesa receipt code) → receipt.
 *     Cancellations (ResultCode 1032 etc.) mark the payment FAILED.
 *
 * The callback leg runs with NO TenantContext - the tenant comes from the
 * payment row found by checkout id, mirroring the invitation acceptance
 * exception. Audits use the "system:mpesa-callback" actor sentinel.
 * Idempotent: replays of the same callback never double-confirm or double-receipt.
 */
import { BillingDb, AuditEntry, type PaymentRow, type ReceiptRow } from "./service.ts";
import { NotFoundError, ValidationError, ConflictError } from "../../lib/tenancy/errors.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import type { DarajaConfig } from "../../lib/mpesa/daraja.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";
import { darajaConfigFromEnv, darajaStkPush, darajaStkQuery, parseStkCallback, type StkPushResult, type StkCallbackResult } from "../../lib/mpesa/daraja.ts";
import { validateRecordPaymentInput } from "./validators.ts";
import { recordPayment } from "./service.ts";

/** MpesaFlowDb = the billing port plus the STK linkage methods. */
export interface MpesaFlowDb extends BillingDb {
  /** Lookup by the globally-unique Daraja checkout id (no tenant filter - the callback has no tenant). */
  findPaymentByCheckoutRequestId(checkoutRequestId: string): Promise<PaymentRow | null>;
  updatePaymentMpesaIds(
    id: string,
    ids: { mpesaCheckoutRequestId?: string; mpesaPhoneNumber?: string; mpesaReceiptNumber?: string },
  ): Promise<void>;
}

/** Injectable transport (tests stub this; production uses the real driver). */
export interface MpesaTransport {
  push: typeof darajaStkPush;
  /** Config override; when absent and a stub is injected the env read is skipped. */
  config?: DarajaConfig;
}

export interface MpesaStkPushInput {
  learnerId: string;
  payerName: string;
  /** Payer MSISDN in international form 2547XXXXXXXX. */
  payerPhone: string;
  amount: number;
  notes?: string;
  /** STK prompt label, max 12 chars (default "SchoolManSys"). */
  accountReference?: string;
}

export interface MpesaStkPushResult {
  payment: Record<string, unknown>;
  stk: StkPushResult;
}

export interface MpesaCallbackOutcome {
  handled: boolean;
  /** "confirmed" | "failed" | "duplicate" | "ignored". */
  outcome?: "confirmed" | "failed" | "duplicate" | "ignored";
  payment?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
  reason?: string;
}

const STUB_DARAJA_CONFIG: DarajaConfig = {
  baseUrl: "https://sandbox.safaricom.co.ke", consumerKey: "stub", consumerSecret: "stub",
  shortcode: "174379", passkey: "stub", callbackBaseUrl: "https://stub.example",
};

function transport(overrides?: Partial<MpesaTransport>): MpesaTransport {
  return { push: overrides?.push ?? darajaStkPush };
}

function resolveConfig(overrides?: Partial<MpesaTransport>): DarajaConfig {
  if (overrides?.config) return overrides.config;
  // A stubbed push must not drag the process env into unit tests.
  if (overrides?.push) return STUB_DARAJA_CONFIG;
  return darajaConfigFromEnv();
}

const CALLBACK_ACTOR = "system:mpesa-callback";

/**
 * Staff action: record the PENDING payment, fire the STK push and persist the
 * checkout ids. The payment stays PENDING until Safaricom calls back (or STK
 * query confirms the transaction).
 */
export async function initiateMpesaStkPush(
  ctx: TenantContext,
  db: MpesaFlowDb,
  input: MpesaStkPushInput,
  transportOverride?: Partial<MpesaTransport>,
): Promise<MpesaStkPushResult> {
  requirePermission(ctx, "finance.payments.record");
  const validation = validateRecordPaymentInput({ ...input, method: "MPESA", stkInitiated: true });
  if (!validation.ok) throw new ValidationError(validation.errors);

  // Record the payment first (PENDING, method MPESA) - reference is generated
  // by recordPayment's sequential generator via BillingDb. stkInitiated tells
  // the validator the receipt code arrives with the Safaricom callback.
  const payment = (await recordPayment(ctx, db, {
    learnerId: input.learnerId,
    payerName: input.payerName,
    payerPhone: input.payerPhone,
    method: "MPESA",
    amount: input.amount,
    notes: input.notes,
    stkInitiated: true,
  })) as { id: string; reference: string; amount: number };

  const cfg = resolveConfig(transportOverride);
  const stk = await transport(transportOverride).push(cfg, {
    amount: Math.round(input.amount),
    msisdn: input.payerPhone,
    accountReference: input.accountReference ?? "SchoolManSys",
    transactionDesc: `Fee payment ${payment.reference}`,
  });

  await db.updatePaymentMpesaIds(payment.id, {
    mpesaCheckoutRequestId: stk.checkoutRequestId,
    mpesaPhoneNumber: input.payerPhone,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.payment_stk_pushed",
    entityType: "Payment",
    entityId: payment.id,
    afterData: {
      reference: payment.reference,
      checkoutRequestId: stk.checkoutRequestId,
      merchantRequestId: stk.merchantRequestId,
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { payment: { ...payment, mpesaCheckoutRequestId: stk.checkoutRequestId }, stk };
}

/** Issue the receipt for a callback-confirmed payment (system actor). */
async function receiptForCallbackPayment(db: MpesaFlowDb, payment: PaymentRow): Promise<ReceiptRow> {
  const existing = await db.findReceiptByPaymentId(payment.id);
  if (existing) return existing;
  const year = new Date().getUTCFullYear();
  const receiptNumber = await (async () => {
    const count = await db.countReceipts(payment.tenantId);
    for (let candidate = count + 1; candidate <= count + 5; candidate++) {
      const num = `REC/${year}/${String(candidate).padStart(4, "0")}`;
      const taken = await db.findReceiptByNumber(payment.tenantId, num);
      if (!taken) return num;
    }
    throw new ConflictError("Could not generate a free receipt number for the M-Pesa callback");
  })();
  return db.createReceipt({
    tenantId: payment.tenantId,
    schoolId: payment.schoolId,
    paymentId: payment.id,
    receiptNumber,
    amount: payment.amount,
  });
}

/**
 * PUBLIC pre-auth entry point for POST /api/billing/mpesa/callback. Parses and
 * validates the raw Safaricom body, then drives the payment state machine.
 * Returns a controlled outcome object (routes answer 200 even for "ignored")
 * so Safaricom's retry logic never storms on transient lookups.
 */
export async function applyMpesaCallback(db: MpesaFlowDb, raw: unknown): Promise<MpesaCallbackOutcome> {
  let parsed: StkCallbackResult;
  try {
    parsed = parseStkCallback(raw);
  } catch (err) {
    if (err instanceof ValidationError) return { handled: false, reason: "malformed_callback" };
    throw err;
  }

  // Tenant resolution: the checkout id is globally unique in Daraja and the
  // callback carries no tenant, so look the payment up without a tenant filter
  // and treat the row's tenantId as the authority afterwards.
  const payment = await db.findPaymentByCheckoutRequestId(parsed.checkoutRequestId);
  if (!payment) return { handled: false, reason: "unknown_checkout_request_id" };

  if (parsed.ok) {
    if (payment.status === "CONFIRMED") {
      return { handled: true, outcome: "duplicate", payment: paymentSnapshotForOutcome(payment) };
    }
    if (payment.status !== "PENDING") {
      return { handled: false, outcome: "ignored", reason: `payment status is ${payment.status}` };
    }
    if (!parsed.receiptNumber) {
      return { handled: false, outcome: "ignored", reason: "callback metadata had no MpesaReceiptNumber" };
    }
    await db.updatePaymentMpesaIds(payment.id, { mpesaReceiptNumber: parsed.receiptNumber });
    await db.updatePaymentStatus(payment.id, "CONFIRMED");
    const confirmed: PaymentRow = { ...payment, status: "CONFIRMED", mpesaReceiptNumber: parsed.receiptNumber };
    const receipt = await receiptForCallbackPayment(db, confirmed);
    await db.writeAudit({
      tenantId: payment.tenantId,
      actorUserId: CALLBACK_ACTOR,
      action: "finance.payment_confirmed",
      entityType: "Payment",
      entityId: payment.id,
      beforeData: { status: payment.status },
      afterData: {
        status: "CONFIRMED",
        reference: payment.reference,
        amount: payment.amount,
        mpesaReceiptNumber: parsed.receiptNumber,
        source: "mpesa_callback",
      },
    });
    await db.writeAudit({
      tenantId: payment.tenantId,
      actorUserId: CALLBACK_ACTOR,
      action: "finance.receipt_issued",
      entityType: "Receipt",
      entityId: receipt.id,
      afterData: {
        receiptNumber: receipt.receiptNumber,
        paymentId: payment.id,
        amount: receipt.amount,
        issuedByUserId: CALLBACK_ACTOR,
      },
    });
    return {
      handled: true,
      outcome: "confirmed",
      payment: paymentSnapshotForOutcome(confirmed),
      receipt: { id: receipt.id, receiptNumber: receipt.receiptNumber, amount: receipt.amount },
    };
  }

  // Not ok: cancelled (1032), unreachable (1037), or provider failure codes.
  if (payment.status === "PENDING") {
    await db.updatePaymentStatus(payment.id, "FAILED");
    await db.writeAudit({
      tenantId: payment.tenantId,
      actorUserId: CALLBACK_ACTOR,
      action: "finance.payment_failed",
      entityType: "Payment",
      entityId: payment.id,
      beforeData: { status: payment.status },
      afterData: {
        status: "FAILED",
        reference: payment.reference,
        resultCode: parsed.resultCode,
        resultDesc: parsed.resultDesc,
        source: "mpesa_callback",
      },
    });
    return {
      handled: true,
      outcome: "failed",
      payment: paymentSnapshotForOutcome({ ...payment, status: "FAILED" }),
      reason: parsed.resultDesc,
    };
  }
  return { handled: true, outcome: "ignored", reason: `payment status is ${payment.status}` };
}

function paymentSnapshotForOutcome(payment: PaymentRow): Record<string, unknown> {
  return {
    id: payment.id,
    tenantId: payment.tenantId,
    reference: payment.reference,
    learnerId: payment.learnerId ?? null,
    payerName: payment.payerName,
    method: payment.method,
    amount: payment.amount,
    status: payment.status,
    mpesaReceiptNumber: payment.mpesaReceiptNumber ?? null,
    mpesaCheckoutRequestId: payment.mpesaCheckoutRequestId ?? null,
  };
}

/** Staff diagnostic: STK query against a payment's checkout id (transport injectable). */
export async function queryMpesaPaymentStatus(
  ctx: TenantContext,
  db: MpesaFlowDb,
  paymentId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.payments.view");
  const payment = await db.findPaymentById(paymentId);
  if (!payment) throw new NotFoundError("Payment");
  if (payment.tenantId !== ctx.tenantId) throw new NotFoundError("Payment");
  if (!payment.mpesaCheckoutRequestId) {
    throw new ConflictError("This payment has no M-Pesa checkout id (STK push not initiated from SchoolManSys)");
  }
  const cfg = darajaConfigFromEnv();
  const query = await darajaStkQuery(cfg, payment.mpesaCheckoutRequestId);
  return {
    paymentId: payment.id,
    reference: payment.reference,
    status: payment.status,
    checkoutRequestId: payment.mpesaCheckoutRequestId,
    query,
  };
}
