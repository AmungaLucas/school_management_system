/**
 * SchoolManSys - billing service unit tests with an in-memory BillingDb.
 *
 * The mock enforces the schema uniques ([tenantId, invoiceNumber],
 * [tenantId, receiptNumber], [tenantId, reference], [paymentId, invoiceId])
 * and re-checks invoice balance math in integer cents, so any float drift in
 * the service fails loudly here. It doubles as the adapter contract
 * documented in CONTRACT.md.
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/billing.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  allocatePayment,
  cancelInvoice,
  confirmPayment,
  generateInvoice,
  issueInvoice,
  issueReceipt,
  listInvoices,
  listPayments,
  listReceipts,
  recordPayment,
  type BillingDb,
} from "../../src/modules/billing/service.ts";
import {
  round2,
  validateAllocatePaymentInput,
  validateGenerateInvoiceInput,
  validateIssueReceiptInput,
  validateRecordPaymentInput,
} from "../../src/modules/billing/validators.ts";

// ── In-memory BillingDb ──────────────────────────────────────────────────────

interface Store {
  learners: Map<string, { id: string; tenantId: string; schoolId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string }>;
  terms: Map<string, { id: string; tenantId: string; schoolId: string; code: string; name: string; startDate: Date; endDate: Date }>;
  chargeLines: Map<string, Array<{ feeStructureItemId?: string | null; description: string; quantity?: number; unitAmount: number }>>;
  invoices: Array<{ id: string; tenantId: string; schoolId: string; invoiceNumber: string; learnerId: string; termId: string; issueDate: Date; dueDate: Date; currency: string; totalAmount: number; amountPaid: number; status: string; notes?: string | null; createdAt: Date; updatedAt: Date }>;
  invoiceItems: Array<{ id: string; tenantId: string; invoiceId: string; feeStructureItemId?: string | null; description: string; quantity: number; unitAmount: number; lineTotal: number }>;
  payments: Array<{ id: string; tenantId: string; schoolId: string; reference: string; learnerId?: string | null; payerName: string; payerPhone?: string | null; method: string; amount: number; currency: string; status: string; paidAt?: Date | null; mpesaReceiptNumber?: string | null; mpesaCheckoutRequestId?: string | null; mpesaPhoneNumber?: string | null; bankReference?: string | null; notes?: string | null; createdAt: Date }>;
  allocations: Array<{ id: string; tenantId: string; paymentId: string; invoiceId: string; amount: number; allocatedAt: Date }>;
  receipts: Array<{ id: string; tenantId: string; schoolId: string; paymentId: string; receiptNumber: string; amount: number; issuedAt: Date; issuedByUserId?: string | null }>;
  audit: Array<{ tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown }>;
}

function makeStore(): Store {
  const far = new Date("2030-12-31T00:00:00Z");
  return {
    learners: new Map([
      ["lrn_1", { id: "lrn_1", tenantId: "tnt_demo", schoolId: "sch_demo", admissionNumber: "ADM/2026/0001", firstName: "Amina", middleName: null, lastName: "Otieno" }],
      ["lrn_9", { id: "lrn_9", tenantId: "tnt_rival", schoolId: "sch_rival", admissionNumber: "ADM/2026/9001", firstName: "Zawadi", middleName: null, lastName: "Njoroge" }],
    ]),
    terms: new Map([
      ["trm_1", { id: "trm_1", tenantId: "tnt_demo", schoolId: "sch_demo", code: "2026-T1", name: "Term 1 2026", startDate: new Date("2026-01-05"), endDate: far }],
      ["trm_9", { id: "trm_9", tenantId: "tnt_rival", schoolId: "sch_rival", code: "2026-T1", name: "Term 1 2026", startDate: new Date("2026-01-05"), endDate: far }],
    ]),
    chargeLines: new Map(),
    invoices: [], invoiceItems: [], payments: [], allocations: [], receipts: [], audit: [],
  };
}

function setCharges(store: Store, tenantId: string, learnerId: string, termId: string, lines: Array<{ description: string; quantity?: number; unitAmount: number }>): void {
  store.chargeLines.set(`${tenantId}:${learnerId}:${termId}`, lines);
}

let seq = 0;
function makeDb(store: Store): BillingDb {
  const nextId = () => `bid_${String(++seq).padStart(4, "0")}`;
  const now = () => new Date();
  return {
    async findLearnerById(id) {
      return store.learners.get(id) ?? null;
    },
    async findTermById(id) {
      return store.terms.get(id) ?? null;
    },
    async listChargeLines(tenantId, learnerId, termId) {
      return store.chargeLines.get(`${tenantId}:${learnerId}:${termId}`) ?? [];
    },

    async findInvoiceById(id) {
      return store.invoices.find((i) => i.id === id) ?? null;
    },
    async findInvoiceByNumber(tenantId, invoiceNumber) {
      return store.invoices.find((i) => i.tenantId === tenantId && i.invoiceNumber === invoiceNumber) ?? null;
    },
    async countInvoices(tenantId) {
      return store.invoices.filter((i) => i.tenantId === tenantId).length;
    },
    async listInvoices(where) {
      const matched = store.invoices
        .filter((i) => i.tenantId === where.tenantId)
        .filter((i) => !where.learnerId || i.learnerId === where.learnerId)
        .filter((i) => !where.termId || i.termId === where.termId)
        .filter((i) => !where.status || i.status === where.status);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createInvoice(data) {
      // Mirror the schema's @@unique([tenantId, invoiceNumber]).
      if (store.invoices.some((i) => i.tenantId === data.tenantId && i.invoiceNumber === data.invoiceNumber)) {
        throw new Error("UNIQUE_VIOLATION: invoices.tenantId_invoiceNumber");
      }
      const invoice = { ...data, id: nextId(), createdAt: now(), updatedAt: now() } as (typeof store.invoices)[number];
      store.invoices.push(invoice);
      return invoice;
    },
    async createInvoiceItems(items) {
      const created = items.map((item) => ({ ...item, id: nextId() }));
      store.invoiceItems.push(...created);
      return created;
    },
    async updateInvoiceStatusAndPaid(id, amountPaid, status) {
      const invoice = store.invoices.find((i) => i.id === id);
      if (!invoice) throw new Error("mock: invoice missing");
      // Balance math re-checked in integer cents - drift fails loudly.
      const paidC = Math.round(amountPaid * 100);
      const totalC = Math.round(invoice.totalAmount * 100);
      if (!Number.isInteger(paidC) || paidC < 0 || paidC > totalC) {
        throw new Error(`mock BALANCE_VIOLATION: amountPaid ${amountPaid} vs total ${invoice.totalAmount}`);
      }
      invoice.amountPaid = paidC / 100;
      invoice.status = status;
      invoice.updatedAt = now();
    },

    async findPaymentById(id) {
      return store.payments.find((p) => p.id === id) ?? null;
    },
    async findPaymentByReference(tenantId, reference) {
      return store.payments.find((p) => p.tenantId === tenantId && p.reference === reference) ?? null;
    },
    async countPayments(tenantId) {
      return store.payments.filter((p) => p.tenantId === tenantId).length;
    },
    async listPayments(where) {
      const matched = store.payments
        .filter((p) => p.tenantId === where.tenantId)
        .filter((p) => !where.learnerId || p.learnerId === where.learnerId)
        .filter((p) => !where.status || p.status === where.status)
        .filter((p) => !where.method || p.method === where.method);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createPayment(data) {
      // Mirror the schema's @@unique([tenantId, reference]).
      if (store.payments.some((p) => p.tenantId === data.tenantId && p.reference === data.reference)) {
        throw new Error("UNIQUE_VIOLATION: payments.tenantId_reference");
      }
      const payment = { ...data, id: nextId(), createdAt: now() } as (typeof store.payments)[number];
      store.payments.push(payment);
      return payment;
    },
    async updatePaymentStatus(id, status) {
      const payment = store.payments.find((p) => p.id === id);
      if (payment) payment.status = status;
    },

    async listAllocationsForPayment(paymentId) {
      return store.allocations.filter((a) => a.paymentId === paymentId);
    },
    async createAllocation(data) {
      // Mirror the schema's @@unique([paymentId, invoiceId]).
      if (store.allocations.some((a) => a.paymentId === data.paymentId && a.invoiceId === data.invoiceId)) {
        throw new Error("UNIQUE_VIOLATION: payment_allocations.paymentId_invoiceId");
      }
      const allocation = { ...data, id: nextId(), allocatedAt: now() };
      store.allocations.push(allocation);
      return allocation;
    },
    async countAllocationsForInvoice(invoiceId) {
      return store.allocations.filter((a) => a.invoiceId === invoiceId).length;
    },

    async findReceiptByPaymentId(paymentId) {
      return store.receipts.find((r) => r.paymentId === paymentId) ?? null;
    },
    async findReceiptByNumber(tenantId, receiptNumber) {
      return store.receipts.find((r) => r.tenantId === tenantId && r.receiptNumber === receiptNumber) ?? null;
    },
    async countReceipts(tenantId) {
      return store.receipts.filter((r) => r.tenantId === tenantId).length;
    },
    async listReceipts(where) {
      const matched = store.receipts
        .filter((r) => r.tenantId === where.tenantId)
        .filter((r) => !where.paymentId || r.paymentId === where.paymentId);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createReceipt(data) {
      // Mirror the schema's @@unique([tenantId, receiptNumber]).
      if (store.receipts.some((r) => r.tenantId === data.tenantId && r.receiptNumber === data.receiptNumber)) {
        throw new Error("UNIQUE_VIOLATION: receipts.tenantId_receiptNumber");
      }
      const receipt = { ...data, id: nextId(), issuedAt: now() };
      store.receipts.push(receipt);
      return receipt;
    },

    async writeAudit(entry) {
      store.audit.push(entry);
    },
  };
}

// ── Fixtures ─────────────────────────────────────────────────────────────────

const ALL_FINANCE = new Set([
  "finance.invoices.view", "finance.invoices.issue",
  "finance.payments.view", "finance.payments.record", "finance.payments.allocate",
  "finance.receipts.view", "finance.receipts.issue",
]);

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_bursar",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_1",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set(ALL_FINANCE),
    ipAddress: "10.0.0.1",
    userAgent: "node-test-agent",
    ...overrides,
  };
}

const DUE = "2030-01-31"; // comfortably in the future for every run
const TUITION = 12000.5;
const LUNCH = 3000.25;
const YEAR = new Date().getUTCFullYear();

const DEMO_CHARGES = [
  { description: "Tuition fee", quantity: 1, unitAmount: TUITION },
  { description: "Lunch program", quantity: 1, unitAmount: LUNCH },
];

/** Generate + issue an invoice for the demo tenant's learner. */
async function issuedInvoice(store: Store, db: BillingDb, lines = DEMO_CHARGES, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  setCharges(store, "tnt_demo", "lrn_1", "trm_1", lines);
  const invoice = await generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE, ...overrides });
  await issueInvoice(buildContext(), db, String(invoice.id));
  return invoice;
}

/** Record + confirm a CASH payment for the demo learner. */
async function confirmedPayment(store: Store, db: BillingDb, amount: number, overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const payment = await recordPayment(buildContext(), db, { learnerId: "lrn_1", amount, method: "CASH", ...overrides });
  await confirmPayment(buildContext(), db, String(payment.id));
  return payment;
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("payment validators: 2dp amounts, method enum, M-Pesa code rules, round2", () => {
  assert.equal(round2(15000.75), 15000.75);
  assert.equal(round2(0.1 + 0.2), 0.3);
  assert.equal(round2(6 / 100 * 100), 6);

  const good = validateRecordPaymentInput({
    learnerId: "lrn_1", amount: 15000.75, method: "MPESA",
    mpesaCode: "SBK4QR7XYZ1", paidAt: "2026-12-07T09:30:00Z",
  });
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.amount, 15000.75);
    assert.equal(good.value.method, "MPESA");
    assert.equal(good.value.mpesaCode, "SBK4QR7XYZ1");
    assert.equal(good.value.paidAt?.getUTCFullYear(), 2026);
  }

  const bad = validateRecordPaymentInput({ learnerId: "lrn_1", amount: 15000.755, method: "PAYPAL" as never });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "amount"));
    assert.ok(bad.errors.some((e) => e.field === "method"));
  }

  const negative = validateRecordPaymentInput({ learnerId: "lrn_1", amount: -500, method: "CASH" });
  assert.equal(negative.ok, false);
  if (!negative.ok) assert.ok(negative.errors.some((e) => e.field === "amount"));

  const noCode = validateRecordPaymentInput({ learnerId: "lrn_1", amount: 100, method: "MPESA" });
  assert.equal(noCode.ok, false);
  if (!noCode.ok) assert.ok(noCode.errors.some((e) => e.field === "mpesaCode"));

  const badCode = validateRecordPaymentInput({ learnerId: "lrn_1", amount: 100, method: "MPESA", mpesaCode: "sbk4qr7x" });
  assert.equal(badCode.ok, false);
  if (!badCode.ok) assert.ok(badCode.errors.some((e) => e.field === "mpesaCode"));

  // Business decision: a code attached to a non-M-Pesa method is rejected.
  const codeOnCash = validateRecordPaymentInput({ learnerId: "lrn_1", amount: 100, method: "CASH", mpesaCode: "SBK4QR7XYZ1" });
  assert.equal(codeOnCash.ok, false);
  if (!codeOnCash.ok) assert.ok(codeOnCash.errors.some((e) => e.field === "mpesaCode"));
});

test("invoice and allocation validators: dueDate ≥ today, 1..20 lines, no duplicate invoices", () => {
  const past = validateGenerateInvoiceInput({ learnerId: "lrn_1", termId: "trm_1", dueDate: "2020-01-01" });
  assert.equal(past.ok, false);
  if (!past.ok) assert.ok(past.errors.some((e) => e.field === "dueDate"));

  const malformed = validateGenerateInvoiceInput({ learnerId: "lrn_1", termId: "trm_1", dueDate: "31/01/2030" });
  assert.equal(malformed.ok, false);
  if (!malformed.ok) assert.ok(malformed.errors.some((e) => e.field === "dueDate"));

  const ok = validateGenerateInvoiceInput({ learnerId: "lrn_1", termId: "trm_1", note: "Term 1 fees" });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.value.notes, "Term 1 fees");

  const empty = validateAllocatePaymentInput({ paymentId: "pay_1", lines: [] });
  assert.equal(empty.ok, false);
  if (!empty.ok) assert.ok(empty.errors.some((e) => e.field === "lines"));

  const tooMany = validateAllocatePaymentInput({
    paymentId: "pay_1",
    lines: Array.from({ length: 21 }, (_, i) => ({ invoiceId: `inv_${i}`, amount: 100 })),
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) assert.ok(tooMany.errors.some((e) => e.field === "lines"));

  const dup = validateAllocatePaymentInput({
    paymentId: "pay_1",
    lines: [{ invoiceId: "inv_1", amount: 100 }, { invoiceId: "inv_1", amount: 50 }],
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.ok(dup.errors.some((e) => e.field === "lines[1].invoiceId"));

  const fineAmount = validateAllocatePaymentInput({ paymentId: "pay_1", lines: [{ invoiceId: "inv_1", amount: 99.999 }] });
  assert.equal(fineAmount.ok, false);
  if (!fineAmount.ok) assert.ok(fineAmount.errors.some((e) => e.field === "lines[0].amount"));

  const valid = validateAllocatePaymentInput({ paymentId: "pay_1", lines: [{ invoiceId: "inv_1", amount: 100.25 }] });
  assert.equal(valid.ok, true);

  const receipt = validateIssueReceiptInput({ paymentId: "pay_1" });
  assert.equal(receipt.ok, true);
  const noReceipt = validateIssueReceiptInput({ paymentId: " " });
  assert.equal(noReceipt.ok, false);
});

// ── Invoice generation ───────────────────────────────────────────────────────

test("generateInvoice: exact lines, exact total, INV/<year>/0001 numbering and audit", async () => {
  const store = makeStore();
  const db = makeDb(store);
  setCharges(store, "tnt_demo", "lrn_1", "trm_1", DEMO_CHARGES);

  const first = await generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE });
  assert.equal(first.status, "DRAFT");
  assert.equal(first.invoiceNumber, `INV/${YEAR}/0001`);
  assert.equal(first.totalAmount, 15000.75); // 12000.50 + 3000.25 - exact
  assert.equal(first.amountPaid, 0);
  assert.equal((first.items as Array<{ lineTotal: number }>).length, 2);
  assert.equal((first.items as Array<{ lineTotal: number }>)[0]?.lineTotal, 12000.5);
  assert.equal((first.items as Array<{ lineTotal: number }>)[1]?.lineTotal, 3000.25);
  assert.equal(store.invoices[0]?.currency, "KES");
  assert.equal(store.invoices[0]?.totalAmount, 15000.75);

  const second = await generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE });
  assert.equal(second.invoiceNumber, `INV/${YEAR}/0002`);

  const audit = store.audit.find((a) => a.action === "finance.invoice_generated");
  assert.ok(audit);
  assert.equal(audit.entityType, "Invoice");
  assert.equal(audit.actorUserId, "usr_bursar");
});

test("generateInvoice: explicit invoiceNumber conflicts when taken, works when free", async () => {
  const store = makeStore();
  const db = makeDb(store);
  setCharges(store, "tnt_demo", "lrn_1", "trm_1", DEMO_CHARGES);

  await generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE, invoiceNumber: "INV-2026-077" });
  await assert.rejects(
    () => generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE, invoiceNumber: "INV-2026-077" }),
    (e: unknown) => e instanceof ConflictError && /INV-2026-077/.test(e.message),
  );

  const next = await generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE, invoiceNumber: "INV-2026-078" });
  assert.equal(next.invoiceNumber, "INV-2026-078");
});

test("generateInvoice: no charges conflicts, unknown learner 404, cross-tenant learner blocked", async () => {
  const store = makeStore();
  const db = makeDb(store);

  await assert.rejects(
    () => generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE }),
    (e: unknown) => e instanceof ConflictError && e.message === "no charges",
  );

  await assert.rejects(
    () => generateInvoice(buildContext(), db, { learnerId: "lrn_missing", termId: "trm_1", dueDate: DUE }),
    NotFoundError,
  );

  // lrn_9 belongs to tnt_rival - the demo bursar must be IDOR-blocked.
  await assert.rejects(
    () => generateInvoice(buildContext(), db, { learnerId: "lrn_9", termId: "trm_1", dueDate: DUE }),
    CrossTenantAccessError,
  );
  assert.equal(store.invoices.length, 0);
  assert.equal(store.audit.length, 0);
});

test("generateInvoice and recordPayment without permission never write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  setCharges(store, "tnt_demo", "lrn_1", "trm_1", DEMO_CHARGES);
  const ctx = buildContext({ permissions: new Set(["finance.invoices.view"]) });

  await assert.rejects(() => generateInvoice(ctx, db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE }), ForbiddenError);
  await assert.rejects(
    () => recordPayment(ctx, db, { learnerId: "lrn_1", amount: 5000, method: "CASH" }),
    ForbiddenError,
  );
  assert.equal(store.invoices.length, 0);
  assert.equal(store.invoiceItems.length, 0);
  assert.equal(store.payments.length, 0);
  assert.equal(store.audit.length, 0);
});

// ── Invoice lifecycle ────────────────────────────────────────────────────────

test("issueInvoice moves DRAFT→ISSUED once; cancelInvoice honours the allocation rule", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const invoice = await issuedInvoice(store, db);
  assert.equal(store.invoices[0]?.status, "ISSUED");
  assert.ok(store.audit.some((a) => a.action === "finance.invoice_issued"));

  // Issuing again conflicts.
  await assert.rejects(
    () => issueInvoice(buildContext(), db, String(invoice.id)),
    (e: unknown) => e instanceof ConflictError && /DRAFT/.test(e.message),
  );

  // A DRAFT invoice cancels cleanly.
  setCharges(store, "tnt_demo", "lrn_1", "trm_1", DEMO_CHARGES);
  const draft = await generateInvoice(buildContext(), db, { learnerId: "lrn_1", termId: "trm_1", dueDate: DUE });
  const cancelled = await cancelInvoice(buildContext(), db, String(draft.id));
  assert.equal(cancelled.status, "CANCELLED");
  await assert.rejects(() => cancelInvoice(buildContext(), db, String(draft.id)), ConflictError);

  // An invoice carrying allocations cannot be cancelled: the natural path
  // trips the status guard (allocation already moved it to PARTIALLY_PAID),
  // and a legacy/imported row still stuck at ISSUED trips the allocation check.
  const paidInvoice = await issuedInvoice(store, db);
  const payment = await confirmedPayment(store, db, 6000.05);
  await allocatePayment(buildContext(), db, {
    paymentId: String(payment.id),
    lines: [{ invoiceId: String(paidInvoice.id), amount: 6000.05 }],
  });
  await assert.rejects(
    () => cancelInvoice(buildContext(), db, String(paidInvoice.id)),
    (e: unknown) => e instanceof ConflictError && /cannot be cancelled/.test(e.message),
  );
  const stuckRow = store.invoices.find((i) => i.id === String(paidInvoice.id));
  if (!stuckRow) throw new Error("mock: invoice missing");
  stuckRow.status = "ISSUED"; // simulate an import that skipped the transition
  await assert.rejects(
    () => cancelInvoice(buildContext(), db, String(paidInvoice.id)),
    (e: unknown) => e instanceof ConflictError && /allocated/.test(e.message),
  );
});

// ── Payments ─────────────────────────────────────────────────────────────────

test("recordPayment: PENDING row, auto reference PAY/<year>/0001, M-Pesa code stored, audit", async () => {
  const store = makeStore();
  const db = makeDb(store);

  const payment = await recordPayment(buildContext(), db, {
    learnerId: "lrn_1", amount: 4500.5, method: "MPESA",
    mpesaCode: "SBK4QR7XYZ1", paidAt: "2026-12-07T09:30:00Z", payerPhone: "0712 345 678",
  });
  assert.equal(payment.status, "PENDING");
  assert.equal(payment.reference, `PAY/${YEAR}/0001`);
  assert.equal(payment.amount, 4500.5);
  assert.equal(payment.mpesaReceiptNumber, "SBK4QR7XYZ1");
  assert.equal(payment.payerName, "Amina Otieno"); // defaulted from the learner
  assert.equal(store.payments[0]?.mpesaPhoneNumber, "0712 345 678");

  const audit = store.audit.find((a) => a.action === "finance.payment_recorded");
  assert.ok(audit);
  const second = await recordPayment(buildContext(), db, { learnerId: "lrn_1", amount: 100, method: "CASH" });
  assert.equal(second.reference, `PAY/${YEAR}/0002`);
});

test("recordPayment: M-Pesa without code → 422; code on CASH → 422 (strict, documented)", async () => {
  const store = makeStore();
  const db = makeDb(store);

  await assert.rejects(
    () => recordPayment(buildContext(), db, { learnerId: "lrn_1", amount: 1000, method: "MPESA" }),
    (e: unknown) => {
      assert.ok(e instanceof ValidationError);
      assert.ok(e.fieldErrors?.some((f) => f.field === "mpesaCode"));
      return true;
    },
  );
  await assert.rejects(
    () => recordPayment(buildContext(), db, { learnerId: "lrn_1", amount: 1000, method: "CASH", mpesaCode: "SBK4QR7XYZ1" }),
    ValidationError,
  );
  assert.equal(store.payments.length, 0);
});

test("confirmPayment: CASH PENDING→CONFIRMED, M-Pesa needs its code, double confirm conflicts", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const payment = await confirmedPayment(store, db, 2500);
  assert.equal(store.payments[0]?.status, "CONFIRMED");
  assert.ok(store.audit.some((a) => a.action === "finance.payment_confirmed"));

  await assert.rejects(() => confirmPayment(buildContext(), db, String(payment.id)), ConflictError);

  // M-Pesa row without a stored code (e.g. created by a callback importer) is unconfirmable.
  store.payments.push({
    id: "pay_mpesa_raw", tenantId: "tnt_demo", schoolId: "sch_demo", reference: "PAY/RAW/0001",
    learnerId: "lrn_1", payerName: "Grace Otieno", payerPhone: null, method: "MPESA",
    amount: 1000, currency: "KES", status: "PENDING", paidAt: null, mpesaReceiptNumber: null,
    mpesaCheckoutRequestId: null, mpesaPhoneNumber: null, bankReference: null, notes: null, createdAt: new Date(),
  });
  await assert.rejects(
    () => confirmPayment(buildContext(), db, "pay_mpesa_raw"),
    (e: unknown) => e instanceof ConflictError && /receipt code/.test(e.message),
  );
});

// ── Allocation invariants ────────────────────────────────────────────────────

test("allocatePayment: line above the invoice balance conflicts and writes nothing", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const invoice = await issuedInvoice(store, db); // total 15000.75
  const payment = await confirmedPayment(store, db, 20000);

  await assert.rejects(
    () => allocatePayment(buildContext(), db, {
      paymentId: String(payment.id),
      lines: [{ invoiceId: String(invoice.id), amount: 16000 }],
    }),
    (e: unknown) => e instanceof ConflictError && /balance/.test(e.message),
  );
  assert.equal(store.allocations.length, 0);
  assert.equal(store.invoices[0]?.amountPaid, 0);
  assert.equal(store.invoices[0]?.status, "ISSUED");
});

test("allocatePayment: lines above the payment's unallocated remainder conflict", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const invoice = await issuedInvoice(store, db); // total 15000.75 > payment
  const payment = await confirmedPayment(store, db, 10000.1);

  await assert.rejects(
    () => allocatePayment(buildContext(), db, {
      paymentId: String(payment.id),
      lines: [{ invoiceId: String(invoice.id), amount: 11000 }],
    }),
    (e: unknown) => e instanceof ConflictError && /remainder/.test(e.message),
  );
  assert.equal(store.allocations.length, 0);

  // Two lines that are each within balance but sum past the remainder also conflict.
  const other = await issuedInvoice(store, db);
  await assert.rejects(
    () => allocatePayment(buildContext(), db, {
      paymentId: String(payment.id),
      lines: [
        { invoiceId: String(invoice.id), amount: 6000.05 },
        { invoiceId: String(other.id), amount: 5000.05 },
      ],
    }),
    (e: unknown) => e instanceof ConflictError && /remainder/.test(e.message),
  );
  assert.equal(store.allocations.length, 0);
  assert.equal(store.invoices[0]?.amountPaid, 0);
});

test("allocatePayment: 10000.10 across 6000.05 + 4000.05 → both PAID, remainder exactly 0", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const a = await issuedInvoice(store, db, [{ description: "Tuition fee", unitAmount: 6000.05 }]);
  const b = await issuedInvoice(store, db, [{ description: "Tuition fee", unitAmount: 4000.05 }]);
  const payment = await confirmedPayment(store, db, 10000.1);

  const result = await allocatePayment(buildContext(), db, {
    paymentId: String(payment.id),
    lines: [
      { invoiceId: String(a.id), amount: 6000.05 },
      { invoiceId: String(b.id), amount: 4000.05 },
    ],
  });

  assert.equal(result.remainingUnallocated, 0); // no float dust
  assert.equal(result.allocatedNow, 10000.1);
  const invoices = result.invoices as Array<{ invoiceId: string; status: string; amountPaid: number }>;
  assert.equal(invoices.find((i) => i.invoiceId === String(a.id))?.status, "PAID");
  assert.equal(invoices.find((i) => i.invoiceId === String(b.id))?.status, "PAID");
  assert.equal(store.invoices.find((i) => i.id === String(a.id))?.amountPaid, 6000.05);
  assert.equal(store.invoices.find((i) => i.id === String(b.id))?.amountPaid, 4000.05);
  assert.equal(store.allocations.length, 2);

  const audit = store.audit.find((x) => x.action === "finance.payment_allocated");
  assert.ok(audit);
  const after = audit?.afterData as { lines: Array<{ amount: number }>; remainingUnallocated: number };
  assert.equal(after.lines.length, 2);
  assert.equal(after.remainingUnallocated, 0);
});

test("allocatePayment: partial allocation → PARTIALLY_PAID; second payment completes → PAID", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const invoice = await issuedInvoice(store, db); // 15000.75
  const first = await confirmedPayment(store, db, 5000);

  const partial = await allocatePayment(buildContext(), db, {
    paymentId: String(first.id),
    lines: [{ invoiceId: String(invoice.id), amount: 5000 }],
  });
  assert.equal(partial.remainingUnallocated, 0);
  assert.equal(store.invoices[0]?.status, "PARTIALLY_PAID");
  assert.equal(store.invoices[0]?.amountPaid, 5000);

  // Same payment cannot allocate the same invoice twice.
  await assert.rejects(
    () => allocatePayment(buildContext(), db, {
      paymentId: String(first.id),
      lines: [{ invoiceId: String(invoice.id), amount: 0 }],
    }),
    (e: unknown) => e instanceof ConflictError && /already has an allocation/.test(e.message),
  );

  const second = await confirmedPayment(store, db, 10000.75);
  await allocatePayment(buildContext(), db, {
    paymentId: String(second.id),
    lines: [{ invoiceId: String(invoice.id), amount: 10000.75 }],
  });
  assert.equal(store.invoices[0]?.status, "PAID");
  assert.equal(store.invoices[0]?.amountPaid, 15000.75);
});

test("allocatePayment: PENDING payment conflicts; cross-tenant payment and invoice blocked", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const invoice = await issuedInvoice(store, db);
  const pending = await recordPayment(buildContext(), db, { learnerId: "lrn_1", amount: 5000, method: "CASH" });

  await assert.rejects(
    () => allocatePayment(buildContext(), db, {
      paymentId: String(pending.id),
      lines: [{ invoiceId: String(invoice.id), amount: 5000 }],
    }),
    (e: unknown) => e instanceof ConflictError && /CONFIRMED/.test(e.message) && /PENDING/.test(e.message),
  );
  assert.equal(store.allocations.length, 0);

  // Rival bursar allocating the demo tenant's payment.
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });
  const payment = await confirmedPayment(store, db, 5000);
  await assert.rejects(
    () => allocatePayment(rival, db, {
      paymentId: String(payment.id),
      lines: [{ invoiceId: String(invoice.id), amount: 5000 }],
    }),
    CrossTenantAccessError,
  );

  // Demo bursar allocating into the rival tenant's invoice.
  setCharges(store, "tnt_rival", "lrn_9", "trm_9", DEMO_CHARGES);
  const rivalInvoice = await generateInvoice(
    buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" }),
    db, { learnerId: "lrn_9", termId: "trm_9", dueDate: DUE },
  );
  await assert.rejects(
    () => allocatePayment(buildContext(), db, {
      paymentId: String(payment.id),
      lines: [{ invoiceId: String(rivalInvoice.id), amount: 5000 }],
    }),
    CrossTenantAccessError,
  );
  assert.equal(store.allocations.length, 0);
});

// ── Receipts ─────────────────────────────────────────────────────────────────

test("issueReceipt: confirmed payment only, once per payment, zero-amount refused", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const payment = await confirmedPayment(store, db, 7000.25);

  const receipt = await issueReceipt(buildContext(), db, { paymentId: String(payment.id) });
  assert.match(String(receipt.receiptNumber), /^REC\/\d{4}\/0001$/);
  assert.equal(receipt.amount, 7000.25);
  assert.equal(receipt.issuedByUserId, "usr_bursar");

  await assert.rejects(
    () => issueReceipt(buildContext(), db, { paymentId: String(payment.id) }),
    (e: unknown) => e instanceof ConflictError && /already been issued/.test(e.message),
  );

  const pending = await recordPayment(buildContext(), db, { learnerId: "lrn_1", amount: 100, method: "CASH" });
  await assert.rejects(
    () => issueReceipt(buildContext(), db, { paymentId: String(pending.id) }),
    (e: unknown) => e instanceof ConflictError && /CONFIRMED/.test(e.message),
  );

  const zero = await confirmedPayment(store, db, 0);
  await assert.rejects(
    () => issueReceipt(buildContext(), db, { paymentId: String(zero.id) }),
    (e: unknown) => e instanceof ConflictError && /zero-amount/.test(e.message),
  );
  assert.equal(store.receipts.length, 1);
});

test("receipt numbering increments per tenant: REC/<year>/0001, REC/<year>/0002", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const first = await confirmedPayment(store, db, 100);
  const second = await confirmedPayment(store, db, 200);

  const r1 = await issueReceipt(buildContext(), db, { paymentId: String(first.id) });
  const r2 = await issueReceipt(buildContext(), db, { paymentId: String(second.id) });
  assert.equal(r1.receiptNumber, `REC/${YEAR}/0001`);
  assert.equal(r2.receiptNumber, `REC/${YEAR}/0002`);
  assert.ok(store.audit.filter((a) => a.action === "finance.receipt_issued").length === 2);
});

// ── Lists ────────────────────────────────────────────────────────────────────

test("lists are tenant-scoped, filterable and permission-gated", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const invoice = await issuedInvoice(store, db);
  const draft = await issuedInvoice(store, db, [{ description: "Boarding", unitAmount: 9000 }]);
  await cancelInvoice(buildContext(), db, String(draft.id));
  const payment = await confirmedPayment(store, db, 1000);
  await issueReceipt(buildContext(), db, { paymentId: String(payment.id) });

  // Rival tenant data that must never leak into the demo tenant's lists.
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });
  setCharges(store, "tnt_rival", "lrn_9", "trm_9", DEMO_CHARGES);
  const rivalInvoice = await generateInvoice(rival, db, { learnerId: "lrn_9", termId: "trm_9", dueDate: DUE });

  const mine = await listInvoices(buildContext(), db, {});
  assert.equal(mine.total, 2);
  const issuedOnly = await listInvoices(buildContext(), db, { status: "ISSUED" });
  assert.equal(issuedOnly.total, 1);
  assert.equal(issuedOnly.rows[0]?.invoiceNumber, invoice.invoiceNumber);
  const byLearner = await listInvoices(buildContext(), db, { learnerId: "lrn_1" });
  assert.equal(byLearner.total, 2);
  assert.equal((await listInvoices(rival, db, {})).total, 1);
  assert.equal((await listInvoices(rival, db, { learnerId: "lrn_1" })).total, 0);

  const payments = await listPayments(buildContext(), db, { status: "CONFIRMED" });
  assert.equal(payments.total, 1);
  assert.equal((await listPayments(rival, db, {})).total, 0);

  const receipts = await listReceipts(buildContext(), db, {});
  assert.equal(receipts.total, 1);
  assert.equal(receipts.rows[0]?.receiptNumber.includes("REC/"), true);
  assert.equal((await listReceipts(rival, db, {})).total, 0);

  await assert.rejects(
    () => listInvoices(buildContext({ permissions: new Set(["finance.payments.view"]) }), db, {}),
    ForbiddenError,
  );
  await assert.rejects(
    () => listReceipts(buildContext({ permissions: new Set(["finance.invoices.view"]) }), db, {}),
    ForbiddenError,
  );
  assert.ok(rivalInvoice); // keeps the fixture referenced
});
