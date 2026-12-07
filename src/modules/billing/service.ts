/**
 * SchoolManSys - billing service (Documents 04, 10 §allocation and 22 §11.4).
 *
 * Invoice generation from term charges, payments (including M-Pesa), payment
 * allocation across invoices and receipts. This is the money module: every
 * amount is handled in INTEGER CENTS internally (Math.round(x * 100)); round2()
 * converts back to KES only on the way out, so float drift never touches a
 * balance. Every function follows the tenancy contract: guard permission →
 * validate → scope (scopedTenantWhere on lists, assertSameTenant by id) →
 * audit. Row shapes mirror prisma/schema.prisma models 1:1. The fees module is
 * NOT imported - charge lines arrive through db.listChargeLines (CONTRACT.md).
 */
import { ConflictError, NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";
import { assertSameTenant, requirePermission, scopedTenantWhere } from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";

import {
  round2,
  validateAllocatePaymentInput,
  validateGenerateInvoiceInput,
  validateIssueReceiptInput,
  validateRecordPaymentInput,
  type AllocatePaymentInput,
  type GenerateInvoiceInput,
  type InvoiceStatus,
  type IssueReceiptInput,
  type PaymentMethod,
  type PaymentStatus,
  type RecordPaymentInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface InvoiceRow {
  id: string;
  tenantId: string;
  schoolId: string;
  invoiceNumber: string; // unique per tenant: @@unique([tenantId, invoiceNumber])
  learnerId: string;
  termId: string;
  issueDate: Date;
  dueDate: Date;
  currency: string; // default "KES"
  totalAmount: number; // Decimal(14,2)
  amountPaid: number; // Decimal(14,2)
  status: InvoiceStatus;
  notes?: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InvoiceItemRow {
  id: string;
  tenantId: string;
  invoiceId: string;
  feeStructureItemId?: string | null;
  description: string;
  quantity: number; // Int, default 1
  unitAmount: number; // Decimal(14,2)
  lineTotal: number; // Decimal(14,2)
}

export interface PaymentRow {
  id: string;
  tenantId: string;
  schoolId: string;
  reference: string; // unique per tenant: @@unique([tenantId, reference])
  learnerId?: string | null;
  payerName: string;
  payerPhone?: string | null;
  method: PaymentMethod;
  amount: number; // Decimal(14,2)
  currency: string; // default "KES"
  status: PaymentStatus;
  paidAt?: Date | null;
  mpesaReceiptNumber?: string | null;
  mpesaCheckoutRequestId?: string | null;
  mpesaPhoneNumber?: string | null;
  bankReference?: string | null;
  notes?: string | null;
  createdAt: Date;
}

export interface PaymentAllocationRow {
  id: string;
  tenantId: string;
  paymentId: string;
  invoiceId: string;
  amount: number; // Decimal(14,2)
  allocatedAt: Date;
}

export interface ReceiptRow {
  id: string;
  tenantId: string;
  schoolId: string;
  paymentId: string;
  receiptNumber: string; // unique per tenant: @@unique([tenantId, receiptNumber])
  amount: number; // Decimal(14,2)
  issuedAt: Date;
  issuedByUserId?: string | null;
}

/** One charge line the fees adapter materialises for a learner + term. */
export interface ChargeLine {
  feeStructureItemId?: string | null;
  description: string;
  quantity?: number; // default 1
  unitAmount: number; // KES, ≤ 2dp
}

export interface LearnerRefRow {
  id: string;
  tenantId: string;
  schoolId: string;
  admissionNumber: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
}

export interface TermRefRow {
  id: string;
  tenantId: string;
  schoolId: string;
  code: string;
  name: string;
  startDate: Date;
  endDate: Date;
}

export interface AuditEntry {
  tenantId: string;
  actorUserId: string;
  action: string;
  entityType: string;
  entityId?: string;
  beforeData?: unknown;
  afterData?: unknown;
  ipAddress?: string;
  userAgent?: string;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

export interface BillingDb {
  findLearnerById(id: string): Promise<LearnerRefRow | null>;
  findTermById(id: string): Promise<TermRefRow | null>;
  /** The fees seam: resolved against fee structures + assignments (see CONTRACT.md). */
  listChargeLines(tenantId: string, learnerId: string, termId: string): Promise<ChargeLine[]>;

  findInvoiceById(id: string): Promise<InvoiceRow | null>;
  findInvoiceByNumber(tenantId: string, invoiceNumber: string): Promise<InvoiceRow | null>;
  countInvoices(tenantId: string): Promise<number>;
  listInvoices(where: { tenantId: string; learnerId?: string; termId?: string; status?: string; skip: number; take: number }): Promise<{ rows: InvoiceRow[]; total: number }>;
  createInvoice(data: Omit<InvoiceRow, "id" | "createdAt" | "updatedAt">): Promise<InvoiceRow>;
  createInvoiceItems(items: Array<Omit<InvoiceItemRow, "id">>): Promise<InvoiceItemRow[]>;
  updateInvoiceStatusAndPaid(id: string, amountPaid: number, status: InvoiceStatus): Promise<void>;

  findPaymentById(id: string): Promise<PaymentRow | null>;
  /** Optional: when absent the schema @@unique([tenantId, reference]) is the backstop. */
  findPaymentByReference?(tenantId: string, reference: string): Promise<PaymentRow | null>;
  countPayments(tenantId: string): Promise<number>;
  listPayments(where: { tenantId: string; learnerId?: string; status?: string; method?: string; skip: number; take: number }): Promise<{ rows: PaymentRow[]; total: number }>;
  createPayment(data: Omit<PaymentRow, "id" | "createdAt">): Promise<PaymentRow>;
  updatePaymentStatus(id: string, status: PaymentStatus): Promise<void>;

  listAllocationsForPayment(paymentId: string): Promise<PaymentAllocationRow[]>;
  createAllocation(data: { tenantId: string; paymentId: string; invoiceId: string; amount: number }): Promise<PaymentAllocationRow>;
  countAllocationsForInvoice(invoiceId: string): Promise<number>;

  findReceiptByPaymentId(paymentId: string): Promise<ReceiptRow | null>;
  findReceiptByNumber(tenantId: string, receiptNumber: string): Promise<ReceiptRow | null>;
  countReceipts(tenantId: string): Promise<number>;
  listReceipts(where: { tenantId: string; paymentId?: string; skip: number; take: number }): Promise<{ rows: ReceiptRow[]; total: number }>;
  createReceipt(data: Omit<ReceiptRow, "id" | "issuedAt">): Promise<ReceiptRow>;

  writeAudit(entry: AuditEntry): Promise<void>;
}

// ── Money helpers (integer cents everywhere) ─────────────────────────────────

/** KES → integer cents. The ONLY entry point for arithmetic. */
function centsOf(n: number): number {
  return Math.round(n * 100);
}

/** Integer cents → KES, via the validator's single rounding conversion. */
function kesOf(cents: number): number {
  return round2(cents / 100);
}

function auditSnapshot(invoice: InvoiceRow): Record<string, unknown> {
  return {
    id: invoice.id,
    invoiceNumber: invoice.invoiceNumber,
    learnerId: invoice.learnerId,
    termId: invoice.termId,
    dueDate: invoice.dueDate.toISOString(),
    currency: invoice.currency,
    totalAmount: invoice.totalAmount,
    amountPaid: invoice.amountPaid,
    status: invoice.status,
  };
}

function paymentSnapshot(payment: PaymentRow): Record<string, unknown> {
  return {
    id: payment.id,
    reference: payment.reference,
    learnerId: payment.learnerId ?? null,
    payerName: payment.payerName,
    method: payment.method,
    amount: payment.amount,
    currency: payment.currency,
    status: payment.status,
    paidAt: payment.paidAt?.toISOString() ?? null,
    mpesaReceiptNumber: payment.mpesaReceiptNumber ?? null,
  };
}

/**
 * Count-based per-tenant sequence number, retried on a concurrent clash,
 * exactly like the learners ADM generator. Returns null after 5 attempts.
 */
async function nextSequentialNumber(
  prefix: "INV" | "REC" | "PAY",
  year: number,
  count: Promise<number>,
  isTaken: (candidate: string) => Promise<boolean>,
): Promise<string | null> {
  let seq = (await count) + 1;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const candidate = `${prefix}/${year}/${String(seq).padStart(4, "0")}`;
    if (!(await isTaken(candidate))) return candidate;
    seq += 1;
  }
  return null;
}

// ── Invoices ─────────────────────────────────────────────────────────────────

/**
 * Generate a DRAFT invoice for one learner + term. Charge lines come from the
 * fees adapter via db.listChargeLines (never from this module); an empty set →
 * CONFLICT ("no charges"). Numbering INV/<year>/<seq>, clash-retried.
 */
export async function generateInvoice(
  ctx: TenantContext,
  db: BillingDb,
  input: GenerateInvoiceInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.invoices.issue");

  const validation = validateGenerateInvoiceInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const learner = await db.findLearnerById(data.learnerId);
  if (!learner) throw new NotFoundError("Learner");
  assertSameTenant(ctx, learner.tenantId);

  const term = await db.findTermById(data.termId);
  if (!term) throw new NotFoundError("Term");
  assertSameTenant(ctx, term.tenantId);

  const chargeLines = await db.listChargeLines(ctx.tenantId, learner.id, term.id);
  if (chargeLines.length === 0) {
    throw new ConflictError("no charges");
  }

  // Exact money math: each line in cents, then one integer sum.
  const items = chargeLines.map((line) => {
    const quantity = Math.max(1, Math.round(line.quantity ?? 1));
    const unitCents = centsOf(line.unitAmount);
    return {
      tenantId: ctx.tenantId,
      feeStructureItemId: line.feeStructureItemId ?? null,
      description: line.description,
      quantity,
      unitAmount: kesOf(unitCents),
      lineTotal: kesOf(unitCents * quantity),
    };
  });
  const totalCents = items.reduce((sum, item) => sum + centsOf(item.lineTotal), 0);

  const issueDate = new Date();
  const year = issueDate.getUTCFullYear();
  let invoiceNumber = data.invoiceNumber;
  if (invoiceNumber) {
    const clash = await db.findInvoiceByNumber(ctx.tenantId, invoiceNumber);
    if (clash) {
      throw new ConflictError(`Invoice number ${invoiceNumber} is already in use in this school`);
    }
  } else {
    invoiceNumber = (await nextSequentialNumber(
      "INV", year, db.countInvoices(ctx.tenantId),
      async (candidate) => (await db.findInvoiceByNumber(ctx.tenantId, candidate)) !== null,
    )) ?? undefined;
    if (!invoiceNumber) {
      throw new ConflictError("Could not generate a free invoice number - supply one explicitly");
    }
  }

  const invoice = await db.createInvoice({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    invoiceNumber,
    learnerId: learner.id,
    termId: term.id,
    issueDate,
    dueDate: data.dueDate ?? term.endDate,
    currency: "KES",
    totalAmount: kesOf(totalCents),
    amountPaid: 0,
    status: "DRAFT",
    notes: data.notes ?? null,
  });
  const createdItems = await db.createInvoiceItems(items.map((item) => ({ ...item, invoiceId: invoice.id })));

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.invoice_generated",
    entityType: "Invoice",
    entityId: invoice.id,
    afterData: {
      ...auditSnapshot(invoice),
      admissionNumber: learner.admissionNumber,
      termCode: term.code,
      items: createdItems.map((i) => ({ description: i.description, quantity: i.quantity, unitAmount: i.unitAmount, lineTotal: i.lineTotal })),
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return {
    ...auditSnapshot(invoice),
    issueDate: invoice.issueDate.toISOString(),
    notes: invoice.notes ?? null,
    items: createdItems.map((i) => ({
      id: i.id, description: i.description, quantity: i.quantity, unitAmount: i.unitAmount, lineTotal: i.lineTotal,
    })),
  };
}

/** DRAFT → ISSUED. Issuing is the point of no return for the amount. */
export async function issueInvoice(
  ctx: TenantContext,
  db: BillingDb,
  invoiceId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.invoices.issue");

  const invoice = await db.findInvoiceById(invoiceId);
  if (!invoice) throw new NotFoundError("Invoice");
  assertSameTenant(ctx, invoice.tenantId);

  if (invoice.status !== "DRAFT") {
    throw new ConflictError(`Only DRAFT invoices can be issued (current status: ${invoice.status})`);
  }

  await db.updateInvoiceStatusAndPaid(invoice.id, invoice.amountPaid, "ISSUED");

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.invoice_issued",
    entityType: "Invoice",
    entityId: invoice.id,
    beforeData: { status: invoice.status },
    afterData: { status: "ISSUED", totalAmount: invoice.totalAmount },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { ...auditSnapshot(invoice), status: "ISSUED" };
}

/** Only a DRAFT, or an ISSUED invoice with zero allocations, may be cancelled. */
export async function cancelInvoice(
  ctx: TenantContext,
  db: BillingDb,
  invoiceId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.invoices.issue");

  const invoice = await db.findInvoiceById(invoiceId);
  if (!invoice) throw new NotFoundError("Invoice");
  assertSameTenant(ctx, invoice.tenantId);

  if (invoice.status !== "DRAFT" && invoice.status !== "ISSUED") {
    throw new ConflictError(`A ${invoice.status} invoice cannot be cancelled`);
  }
  if (invoice.status === "ISSUED") {
    const allocations = await db.countAllocationsForInvoice(invoice.id);
    if (allocations > 0 || centsOf(invoice.amountPaid) > 0) {
      throw new ConflictError(`Invoice ${invoice.invoiceNumber} has payments allocated and cannot be cancelled`);
    }
  }

  await db.updateInvoiceStatusAndPaid(invoice.id, invoice.amountPaid, "CANCELLED");

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.invoice_cancelled",
    entityType: "Invoice",
    entityId: invoice.id,
    beforeData: { status: invoice.status },
    afterData: { status: "CANCELLED", invoiceNumber: invoice.invoiceNumber },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { ...auditSnapshot(invoice), status: "CANCELLED" };
}

// ── Payments ─────────────────────────────────────────────────────────────────

/**
 * Record a payment; the row starts PENDING and only confirmPayment moves it to
 * CONFIRMED (allocation requires CONFIRMED). mpesaCode is stored as
 * Payment.mpesaReceiptNumber; payerName defaults to the learner's full name.
 */
export async function recordPayment(
  ctx: TenantContext,
  db: BillingDb,
  input: RecordPaymentInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.payments.record");

  const validation = validateRecordPaymentInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const learner = await db.findLearnerById(data.learnerId);
  if (!learner) throw new NotFoundError("Learner");
  assertSameTenant(ctx, learner.tenantId);

  const paidAt = data.paidAt ?? new Date();
  const year = paidAt.getUTCFullYear();
  let reference = data.reference;
  if (reference) {
    const clash = db.findPaymentByReference
      ? await db.findPaymentByReference(ctx.tenantId, reference)
      : null;
    if (clash) {
      throw new ConflictError(`Payment reference ${reference} is already in use in this school`);
    }
  } else {
    reference = (await nextSequentialNumber(
      "PAY", year, db.countPayments(ctx.tenantId),
      async (candidate) => (db.findPaymentByReference
        ? (await db.findPaymentByReference(ctx.tenantId, candidate)) !== null
        : false),
    )) ?? undefined;
    if (!reference) {
      throw new ConflictError("Could not generate a free payment reference - supply one explicitly");
    }
  }

  const payment = await db.createPayment({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    reference,
    learnerId: learner.id,
    payerName: data.payerName ?? `${learner.firstName} ${learner.lastName}`.replace(/\s+/g, " ").trim(),
    payerPhone: data.payerPhone ?? null,
    method: data.method,
    amount: data.amount, // already ≤2dp-checked; Payment.amount IS the amountPaid
    currency: "KES",
    status: "PENDING",
    paidAt,
    mpesaReceiptNumber: data.mpesaCode ?? null,
    mpesaCheckoutRequestId: null,
    mpesaPhoneNumber: data.method === "MPESA" ? data.payerPhone ?? null : null,
    bankReference: null,
    notes: data.notes ?? null,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.payment_recorded",
    entityType: "Payment",
    entityId: payment.id,
    afterData: paymentSnapshot(payment),
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return paymentSnapshot(payment);
}

/** PENDING → CONFIRMED only; M-Pesa payments need their receipt code on file. */
export async function confirmPayment(
  ctx: TenantContext,
  db: BillingDb,
  paymentId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.payments.record");

  const payment = await db.findPaymentById(paymentId);
  if (!payment) throw new NotFoundError("Payment");
  assertSameTenant(ctx, payment.tenantId);

  if (payment.status !== "PENDING") {
    throw new ConflictError(`Only PENDING payments can be confirmed (current status: ${payment.status})`);
  }
  if (payment.method === "MPESA" && !payment.mpesaReceiptNumber) {
    throw new ConflictError("M-Pesa payment cannot be confirmed without the M-Pesa receipt code");
  }

  await db.updatePaymentStatus(payment.id, "CONFIRMED");

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.payment_confirmed",
    entityType: "Payment",
    entityId: payment.id,
    beforeData: { status: payment.status },
    afterData: { status: "CONFIRMED", reference: payment.reference, amount: payment.amount },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return { ...paymentSnapshot(payment), status: "CONFIRMED" };
}

// ── Allocation (the invariant core) ──────────────────────────────────────────

/**
 * Allocate a CONFIRMED payment across invoices. INVARIANTS (all math in
 * integer cents; violation → ConflictError naming the constraint):
 *   1. the payment must be CONFIRMED - never allocate PENDING/FAILED/REVERSED money;
 *   2. each line amount ≤ the invoice's outstanding balance
 *      (totalAmount - amountPaid); the invoice must be ISSUED or
 *      PARTIALLY_PAID, belong to the context tenant, and not already be
 *      allocated by this payment (@@unique([paymentId, invoiceId]));
 *   3. the running sum of lines ≤ the payment's unallocated remainder
 *      (amount minus what is already allocated to other invoices).
 * Every line is verified before anything is written (all-or-nothing per call).
 */
export async function allocatePayment(
  ctx: TenantContext,
  db: BillingDb,
  input: AllocatePaymentInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.payments.allocate");

  const validation = validateAllocatePaymentInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const value = validation.value;

  const payment = await db.findPaymentById(value.paymentId);
  if (!payment) throw new NotFoundError("Payment");
  assertSameTenant(ctx, payment.tenantId);

  // Invariant 1: only confirmed money moves.
  if (payment.status !== "CONFIRMED") {
    throw new ConflictError(`Payment must be CONFIRMED before allocation (current status: ${payment.status})`);
  }

  const paymentCents = centsOf(payment.amount);
  const existingAllocations = await db.listAllocationsForPayment(payment.id);
  const allocatedCents = existingAllocations.reduce((sum, a) => sum + centsOf(a.amount), 0);
  const remainingCents = paymentCents - allocatedCents;

  const alreadyAllocatedInvoiceIds = new Set(existingAllocations.map((a) => a.invoiceId));

  // Verify every line BEFORE writing anything (all-or-nothing per call).
  interface PreparedLine {
    invoice: InvoiceRow;
    amountCents: number;
    newPaidCents: number;
    newStatus: InvoiceStatus;
  }
  const prepared: PreparedLine[] = [];
  let runningCents = 0;
  for (const line of value.lines) {
    const invoice = await db.findInvoiceById(line.invoiceId);
    if (!invoice) throw new NotFoundError("Invoice");
    assertSameTenant(ctx, invoice.tenantId);

    if (invoice.status !== "ISSUED" && invoice.status !== "PARTIALLY_PAID") {
      throw new ConflictError(`Invoice ${invoice.invoiceNumber} is ${invoice.status} and cannot receive allocations`);
    }
    if (alreadyAllocatedInvoiceIds.has(invoice.id)) {
      throw new ConflictError(`Invoice ${invoice.invoiceNumber} already has an allocation for this payment`);
    }

    const lineCents = centsOf(line.amount);
    const balanceCents = centsOf(invoice.totalAmount) - centsOf(invoice.amountPaid);
    // Invariant 2: never allocate more than the invoice's outstanding balance.
    if (lineCents > balanceCents) {
      throw new ConflictError(
        `Allocation of KES ${kesOf(lineCents)} exceeds the outstanding balance of KES ${kesOf(balanceCents)} on invoice ${invoice.invoiceNumber}`,
      );
    }

    runningCents += lineCents;
    // Invariant 3: never allocate more than the payment's unallocated remainder.
    if (runningCents > remainingCents) {
      throw new ConflictError(
        `Allocation lines total KES ${kesOf(runningCents)}, exceeding the unallocated remainder of KES ${kesOf(remainingCents)} on payment ${payment.reference}`,
      );
    }

    const newPaidCents = centsOf(invoice.amountPaid) + lineCents;
    prepared.push({
      invoice,
      amountCents: lineCents,
      newPaidCents,
      newStatus: newPaidCents === centsOf(invoice.totalAmount) ? "PAID" : "PARTIALLY_PAID",
    });
  }

  // Apply: invoice balances move first, then the allocation rows.
  const allocations: PaymentAllocationRow[] = [];
  const invoiceResults: Record<string, unknown>[] = [];
  for (const line of prepared) {
    await db.updateInvoiceStatusAndPaid(line.invoice.id, kesOf(line.newPaidCents), line.newStatus);
    allocations.push(await db.createAllocation({
      tenantId: ctx.tenantId,
      paymentId: payment.id,
      invoiceId: line.invoice.id,
      amount: kesOf(line.amountCents),
    }));
    invoiceResults.push({
      invoiceId: line.invoice.id,
      invoiceNumber: line.invoice.invoiceNumber,
      amountAllocated: kesOf(line.amountCents),
      amountPaid: kesOf(line.newPaidCents),
      status: line.newStatus,
    });
  }

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.payment_allocated",
    entityType: "Payment",
    entityId: payment.id,
    beforeData: { paymentStatus: payment.status, amountPaidBefore: kesOf(allocatedCents) },
    afterData: {
      reference: payment.reference,
      lines: value.lines.map((l) => ({ invoiceId: l.invoiceId, amount: l.amount })),
      invoices: invoiceResults,
      remainingUnallocated: kesOf(remainingCents - runningCents),
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return {
    paymentId: payment.id,
    reference: payment.reference,
    amount: payment.amount,
    allocatedNow: kesOf(runningCents),
    remainingUnallocated: kesOf(remainingCents - runningCents),
    invoices: invoiceResults,
    allocations: allocations.map((a) => ({ id: a.id, invoiceId: a.invoiceId, amount: a.amount })),
  };
}

// ── Receipts ─────────────────────────────────────────────────────────────────

/**
 * Issue a receipt for a CONFIRMED payment with amount > 0. Full allocation is
 * NOT required, and a payment can only ever carry one receipt
 * (REC/<year>/<seq> per tenant).
 */
export async function issueReceipt(
  ctx: TenantContext,
  db: BillingDb,
  input: IssueReceiptInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.receipts.issue");

  const validation = validateIssueReceiptInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const value = validation.value;

  const payment = await db.findPaymentById(value.paymentId);
  if (!payment) throw new NotFoundError("Payment");
  assertSameTenant(ctx, payment.tenantId);

  if (payment.status !== "CONFIRMED") {
    throw new ConflictError(`Receipts can only be issued for CONFIRMED payments (current status: ${payment.status})`);
  }
  if (centsOf(payment.amount) <= 0) {
    throw new ConflictError("Cannot issue a receipt for a zero-amount payment");
  }
  const existing = await db.findReceiptByPaymentId(payment.id);
  if (existing) {
    throw new ConflictError(`A receipt (${existing.receiptNumber}) has already been issued for payment ${payment.reference}`);
  }

  const year = new Date().getUTCFullYear();
  const receiptNumber = await nextSequentialNumber(
    "REC", year, db.countReceipts(ctx.tenantId),
    async (candidate) => (await db.findReceiptByNumber(ctx.tenantId, candidate)) !== null,
  );
  if (!receiptNumber) {
    throw new ConflictError("Could not generate a free receipt number");
  }

  const receipt = await db.createReceipt({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    paymentId: payment.id,
    receiptNumber,
    amount: payment.amount,
    issuedByUserId: ctx.userId,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId,
    actorUserId: ctx.userId,
    action: "finance.receipt_issued",
    entityType: "Receipt",
    entityId: receipt.id,
    afterData: {
      receiptNumber,
      paymentId: payment.id,
      reference: payment.reference,
      amount: receipt.amount,
      issuedByUserId: ctx.userId,
    },
    ipAddress: ctx.ipAddress,
    userAgent: ctx.userAgent,
  });

  return {
    id: receipt.id,
    receiptNumber: receipt.receiptNumber,
    paymentId: payment.id,
    reference: payment.reference,
    learnerId: payment.learnerId ?? null,
    amount: receipt.amount,
    currency: payment.currency,
    method: payment.method,
    issuedAt: receipt.issuedAt.toISOString(),
    issuedByUserId: receipt.issuedByUserId ?? null,
  };
}

// ── Lists (tenant-scoped, paginated like learners) ───────────────────────────

/** Shared pagination defaults: page ≥ 1, pageSize ≤ 100. */
function pageBounds(filter: { page?: number; pageSize?: number }): { page: number; pageSize: number; skip: number; take: number } {
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

export async function listInvoices(
  ctx: TenantContext,
  db: BillingDb,
  filter: { learnerId?: string; termId?: string; status?: string; page?: number; pageSize?: number },
): Promise<{ rows: InvoiceRow[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "finance.invoices.view");
  const { page, pageSize, skip, take } = pageBounds(filter);
  const result = await db.listInvoices({
    ...scopedTenantWhere(ctx),
    learnerId: filter.learnerId, termId: filter.termId, status: filter.status, skip, take,
  });
  return { rows: result.rows, total: result.total, page, pageSize };
}

export async function listPayments(
  ctx: TenantContext,
  db: BillingDb,
  filter: { learnerId?: string; status?: string; method?: string; page?: number; pageSize?: number },
): Promise<{ rows: PaymentRow[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "finance.payments.view");
  const { page, pageSize, skip, take } = pageBounds(filter);
  const result = await db.listPayments({
    ...scopedTenantWhere(ctx),
    learnerId: filter.learnerId, status: filter.status, method: filter.method, skip, take,
  });
  return { rows: result.rows, total: result.total, page, pageSize };
}

export async function listReceipts(
  ctx: TenantContext,
  db: BillingDb,
  filter: { paymentId?: string; page?: number; pageSize?: number },
): Promise<{ rows: ReceiptRow[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "finance.receipts.view");
  const { page, pageSize, skip, take } = pageBounds(filter);
  const result = await db.listReceipts({
    ...scopedTenantWhere(ctx),
    paymentId: filter.paymentId, skip, take,
  });
  return { rows: result.rows, total: result.total, page, pageSize };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeBillingService(ctxProvider: () => TenantContext, db: BillingDb) {
  return {
    generateInvoice: (input: GenerateInvoiceInput) => generateInvoice(ctxProvider(), db, input),
    issueInvoice: (invoiceId: string) => issueInvoice(ctxProvider(), db, invoiceId),
    cancelInvoice: (invoiceId: string) => cancelInvoice(ctxProvider(), db, invoiceId),
    recordPayment: (input: RecordPaymentInput) => recordPayment(ctxProvider(), db, input),
    confirmPayment: (paymentId: string) => confirmPayment(ctxProvider(), db, paymentId),
    allocatePayment: (input: AllocatePaymentInput) => allocatePayment(ctxProvider(), db, input),
    issueReceipt: (input: IssueReceiptInput) => issueReceipt(ctxProvider(), db, input),
    listInvoices: (filter: Parameters<typeof listInvoices>[2]) => listInvoices(ctxProvider(), db, filter),
    listPayments: (filter: Parameters<typeof listPayments>[2]) => listPayments(ctxProvider(), db, filter),
    listReceipts: (filter: Parameters<typeof listReceipts>[2]) => listReceipts(ctxProvider(), db, filter),
  };
}
