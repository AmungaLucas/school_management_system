/**
 * SchoolManSys - Paystack client and payment flow (billing). Paystack is the
 * card / mobile-money PSP beside M-Pesa: staff record a PENDING CARD payment,
 * the learner's guardian pays on Paystack's hosted page, and the signed
 * webhook (charge.success) confirms the payment and issues the receipt - the
 * same PENDING → CONFIRMED → receipt chain the M-Pesa callback drives.
 *
 * The client is dependency-free (fetch), config comes from the environment
 * (PAYSTACK_SECRET_KEY / PAYSTACK_PUBLIC_KEY, see .env.example), and the
 * webhook signature check is HMAC-SHA512 over the raw body with the secret
 * key (Paystack's documented scheme). Webhook handling is PUBLIC pre-auth:
 * the tenant comes from the payment row found by our reference.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { BillingDb, type PaymentRow } from "./service.ts";
import { ValidationError, ConflictError } from "../../lib/tenancy/errors.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";
import { validateRecordPaymentInput } from "./validators.ts";
import { recordPayment } from "./service.ts";

export interface PaystackConfig {
  secretKey: string;
  baseUrl: string;
}

/** Read Paystack settings from the environment; secret key is required. */
export function paystackConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PaystackConfig {
  if (!env.PAYSTACK_SECRET_KEY) {
    throw new ValidationError(
      [{ field: "PAYSTACK_SECRET_KEY", message: "PAYSTACK_SECRET_KEY is required by the Paystack driver" }],
      "Paystack configuration is incomplete - missing environment variables: PAYSTACK_SECRET_KEY",
    );
  }
  return { secretKey: env.PAYSTACK_SECRET_KEY, baseUrl: env.PAYSTACK_BASE_URL ?? "https://api.paystack.co" };
}

/** Error carrying the provider status/payload for route envelopes. */
export class PaystackError extends Error {
  constructor(
    public readonly status: number,
    public readonly payload: unknown,
    message: string,
  ) {
    super(message);
    this.name = "PaystackError";
  }
}

async function paystackJson<T>(cfg: PaystackConfig, path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.baseUrl}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${cfg.secretKey}` },
    });
  } catch (cause) {
    throw new PaystackError(0, null, `Paystack request failed: ${(cause as Error).message}`);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) throw new PaystackError(res.status, body, `Paystack responded ${res.status}`);
  return body as T;
}

export interface PaystackInitResult {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}

/** Initialize a hosted checkout for a KES amount (whole KES ≥ 1). */
export async function paystackInitialize(
  cfg: PaystackConfig,
  input: { email: string; amount: number; reference: string; callbackUrl?: string; metadata?: Record<string, unknown> },
  fetchImpl: typeof fetch = fetch,
): Promise<PaystackInitResult> {
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)) {
    throw new ValidationError([{ field: "email", message: "A valid payer email is required for Paystack checkout" }]);
  }
  if (!Number.isInteger(input.amount) || input.amount < 1 || input.amount > 10_000_000) {
    throw new ValidationError([{ field: "amount", message: "Paystack amount must be a whole number between 1 and 10000000 KES" }]);
  }
  const body = await paystackJson<{ status?: boolean; data?: { authorization_url?: string; access_code?: string; reference?: string } }>(
    cfg,
    "/transaction/initialize",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: input.email,
        amount: Math.round(input.amount * 100), // subunits (cents)
        currency: "KES",
        reference: input.reference,
        callback_url: input.callbackUrl,
        metadata: input.metadata,
      }),
    },
    fetchImpl,
  );
  if (!body?.status || !body.data?.authorization_url) {
    throw new PaystackError(0, body, "Paystack initialize returned no authorization_url");
  }
  return {
    authorizationUrl: body.data.authorization_url,
    accessCode: body.data.access_code ?? "",
    reference: body.data.reference ?? input.reference,
  };
}

export interface PaystackVerifyResult {
  status: string;
  reference: string;
  amount: number;
  currency: string;
  paidAt?: string;
}

/** Verify a transaction server-side (never trust the redirect alone). */
export async function paystackVerify(
  cfg: PaystackConfig,
  reference: string,
  fetchImpl: typeof fetch = fetch,
): Promise<PaystackVerifyResult> {
  const body = await paystackJson<{ status?: boolean; data?: { status?: string; reference?: string; amount?: number; currency?: string; paid_at?: string } }>(
    cfg,
    `/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Accept: "application/json" } },
    fetchImpl,
  );
  if (!body?.status || !body.data) throw new PaystackError(0, body, "Paystack verify returned no data");
  return {
    status: body.data.status ?? "unknown",
    reference: body.data.reference ?? reference,
    amount: (body.data.amount ?? 0) / 100,
    currency: body.data.currency ?? "KES",
    paidAt: body.data.paid_at,
  };
}

/**
 * Paystack webhook signature: HMAC-SHA512 over the RAW request body with the
 * secret key, hex-encoded (Paystack docs). Compare in constant time.
 */
export function verifyPaystackSignature(rawBody: string, signature: string | null, secretKey: string): boolean {
  if (!signature) return false;
  const expected = createHmac("sha512", secretKey).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

/** PaystackFlowDb = the billing port plus the webhook lookups. */
export interface PaystackFlowDb extends BillingDb {
  /** Lookup by the Paystack reference stored on Payment.bankReference (no tenant filter - webhook is pre-auth). */
  findPaymentByBankReference(bankReference: string): Promise<PaymentRow | null>;
  updatePaymentBankReference(id: string, bankReference: string): Promise<void>;
}

export interface PaystackPaymentInput {
  learnerId: string;
  payerName: string;
  payerEmail: string;
  amount: number;
  notes?: string;
  callbackUrl?: string;
}

export interface PaystackPaymentResult {
  payment: Record<string, unknown>;
  checkout: PaystackInitResult;
}

const WEBHOOK_ACTOR = "system:paystack-webhook";

/**
 * Staff action: record a PENDING CARD payment and open a Paystack hosted
 * checkout. The Paystack reference is stored on Payment.bankReference; the
 * webhook (or a manual verify) confirms it later.
 */
export async function initiatePaystackPayment(
  ctx: TenantContext,
  db: PaystackFlowDb,
  input: PaystackPaymentInput,
  cfg: PaystackConfig = paystackConfigFromEnv(),
  fetchImpl: typeof fetch = fetch,
): Promise<PaystackPaymentResult> {
  requirePermission(ctx, "finance.payments.record");
  const validation = validateRecordPaymentInput({
    learnerId: input.learnerId,
    amount: input.amount,
    method: "CARD",
    payerName: input.payerName,
  });
  if (!validation.ok) throw new ValidationError(validation.errors);

  const payment = (await recordPayment(ctx, db, {
    learnerId: input.learnerId,
    amount: input.amount,
    method: "CARD",
    payerName: input.payerName,
    notes: input.notes,
  })) as { id: string; reference: string; amount: number };

  // The Paystack reference doubles as the webhook lookup key. Prefix keeps it
  // distinguishable from bank references in the audit trail.
  const reference = `PSK-${payment.reference.replace(/\//g, "-")}`;
  await db.updatePaymentBankReference(payment.id, reference);

  const checkout = await paystackInitialize(
    cfg,
    {
      email: input.payerEmail,
      amount: input.amount,
      reference,
      callbackUrl: input.callbackUrl,
      metadata: { paymentId: payment.id, tenantId: ctx.tenantId, reference: payment.reference },
    },
    fetchImpl,
  );

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.payment_paystack_initialized",
    entityType: "Payment",
    entityId: payment.id,
    afterData: { reference: payment.reference, paystackReference: reference, email: input.payerEmail },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return {
    payment: { ...payment, bankReference: reference },
    checkout,
  };
}

export interface PaystackWebhookOutcome {
  handled: boolean;
  /** "confirmed" | "duplicate" | "ignored". */
  outcome?: "confirmed" | "duplicate" | "ignored";
  payment?: Record<string, unknown>;
  receipt?: Record<string, unknown>;
  reason?: string;
}

/**
 * PUBLIC pre-auth entry point for POST /api/billing/paystack/webhook. Verifies
 * the HMAC signature against the RAW body, then processes charge.success
 * events idempotently (confirmed payments are acknowledged, not re-processed).
 */
export async function applyPaystackWebhook(
  db: PaystackFlowDb,
  rawBody: string,
  signature: string | null,
  cfg: PaystackConfig = paystackConfigFromEnv(),
): Promise<PaystackWebhookOutcome> {
  if (!verifyPaystackSignature(rawBody, signature, cfg.secretKey)) {
    throw new ValidationError([{ field: "x-paystack-signature", message: "Invalid webhook signature" }], "Invalid Paystack webhook signature");
  }
  let event: { event?: string; data?: { reference?: string; status?: string; amount?: number } };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { handled: false, reason: "malformed_json" };
  }
  if (event.event !== "charge.success") {
    return { handled: false, outcome: "ignored", reason: `event ${event.event ?? "unknown"} not handled` };
  }
  const reference = event.data?.reference;
  if (!reference) return { handled: false, reason: "missing_reference" };

  const payment = await db.findPaymentByBankReference(reference);
  if (!payment) return { handled: false, reason: "unknown_reference" };

  if (payment.status === "CONFIRMED") {
    return { handled: true, outcome: "duplicate", payment: paymentSnapshot(payment) };
  }
  if (payment.status !== "PENDING") {
    return { handled: false, outcome: "ignored", reason: `payment status is ${payment.status}` };
  }
  if (event.data?.status && event.data.status !== "success") {
    await db.updatePaymentStatus(payment.id, "FAILED");
    return { handled: true, outcome: "ignored", reason: `charge status ${event.data.status}` };
  }

  await db.updatePaymentStatus(payment.id, "CONFIRMED");
  const confirmed: PaymentRow = { ...payment, status: "CONFIRMED" };
  const receipt = await receiptForWebhookPayment(db, confirmed);
  await db.writeAudit({
    tenantId: payment.tenantId,
    actorUserId: WEBHOOK_ACTOR,
    action: "finance.payment_confirmed",
    entityType: "Payment",
    entityId: payment.id,
    beforeData: { status: payment.status },
    afterData: {
      status: "CONFIRMED",
      reference: payment.reference,
      amount: payment.amount,
      paystackReference: reference,
      source: "paystack_webhook",
    },
  });
  await db.writeAudit({
    tenantId: payment.tenantId,
    actorUserId: WEBHOOK_ACTOR,
    action: "finance.receipt_issued",
    entityType: "Receipt",
    entityId: receipt.id,
    afterData: {
      receiptNumber: receipt.receiptNumber,
      paymentId: payment.id,
      amount: receipt.amount,
      issuedByUserId: WEBHOOK_ACTOR,
    },
  });
  return {
    handled: true,
    outcome: "confirmed",
    payment: paymentSnapshot(confirmed),
    receipt: { id: receipt.id, receiptNumber: receipt.receiptNumber, amount: receipt.amount },
  };
}

async function receiptForWebhookPayment(db: PaystackFlowDb, payment: PaymentRow) {
  const existing = await db.findReceiptByPaymentId(payment.id);
  if (existing) return existing;
  const year = new Date().getUTCFullYear();
  const count = await db.countReceipts(payment.tenantId);
  for (let candidate = count + 1; candidate <= count + 5; candidate++) {
    const num = `REC/${year}/${String(candidate).padStart(4, "0")}`;
    const taken = await db.findReceiptByNumber(payment.tenantId, num);
    if (!taken) {
      return db.createReceipt({
        tenantId: payment.tenantId,
        schoolId: payment.schoolId,
        paymentId: payment.id,
        receiptNumber: num,
        amount: payment.amount,
      });
    }
  }
  throw new ConflictError("Could not generate a free receipt number for the Paystack webhook");
}

function paymentSnapshot(payment: PaymentRow): Record<string, unknown> {
  return {
    id: payment.id,
    tenantId: payment.tenantId,
    reference: payment.reference,
    method: payment.method,
    amount: payment.amount,
    status: payment.status,
    bankReference: payment.bankReference ?? null,
  };
}
