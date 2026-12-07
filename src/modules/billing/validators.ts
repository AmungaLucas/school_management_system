/**
 * SchoolManSys - billing validators (Documents 04, 10 §allocation and 22 §11.4).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`. Money rules
 * are strict because this is the money module: amounts must be non-negative
 * numbers with at most 2 decimal places (KES cents), checked exactly with
 * Math.round(x * 100) / 100 === x. All service arithmetic happens in integer
 * cents; round2() is the single cents→KES conversion on the way out.
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

// ── Enums (mirror prisma/schema.prisma) ──────────────────────────────────────

export type PaymentMethod = "MPESA" | "BANK_TRANSFER" | "CASH" | "CHEQUE" | "CARD" | "OTHER";
export type InvoiceStatus = "DRAFT" | "ISSUED" | "PARTIALLY_PAID" | "PAID" | "OVERDUE" | "CANCELLED";
export type PaymentStatus = "PENDING" | "CONFIRMED" | "FAILED" | "REVERSED";

const PAYMENT_METHODS: PaymentMethod[] = ["MPESA", "BANK_TRANSFER", "CASH", "CHEQUE", "CARD", "OTHER"];
const MPESA_CODE_PATTERN = /^[A-Z0-9]{8,15}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_PATTERN = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const ID_PATTERN = /^[\w.\-:]{1,64}$/;
const REFERENCE_PATTERN = /^[\w.\-/]{1,40}$/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

/**
 * The single cents→KES conversion. Banker's-unfriendly on purpose: it rounds
 * half away from zero via Math.round, matching M-Pesa / ledger expectations.
 * Callers must do arithmetic in integer cents and only round for output.
 */
export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Non-negative number with at most 2 decimal places, or undefined + error. */
function validateAmount(
  raw: unknown,
  field: string,
  errors: FieldError[],
): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    errors.push({ field, message: "Enter the amount as a number" });
    return undefined;
  }
  if (raw < 0) {
    errors.push({ field, message: "The amount cannot be negative" });
    return undefined;
  }
  // Exact 2-decimal-place check - never trust floating point beyond cents.
  if (Math.round(raw * 100) / 100 !== raw) {
    errors.push({ field, message: "Use at most 2 decimal places (KES cents)" });
    return undefined;
  }
  return raw;
}

function validateId(
  raw: string | undefined,
  field: string,
  required: boolean,
  errors: FieldError[],
): string | undefined {
  const value = typeof raw === "string" ? raw.trim() : undefined;
  if (!value) {
    if (required) errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (!ID_PATTERN.test(value)) {
    errors.push({ field, message: "Invalid identifier" });
    return undefined;
  }
  return value;
}

/** ISO date (YYYY-MM-DD) that may not lie before today (UTC), or undefined. */
function validateDueDate(raw: string | undefined, field: string, errors: FieldError[]): Date | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!ISO_DATE_PATTERN.test(raw)) {
    errors.push({ field, message: "Use the YYYY-MM-DD date format" });
    return undefined;
  }
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    errors.push({ field, message: "Not a valid calendar date" });
    return undefined;
  }
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (raw < todayUtc) {
    errors.push({ field, message: "The due date cannot be in the past" });
    return undefined;
  }
  return d;
}

/** ISO date or datetime → Date, or undefined + error. */
function validatePaidAt(raw: string | undefined, field: string, errors: FieldError[]): Date | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (!DATETIME_PATTERN.test(raw)) {
    errors.push({ field, message: "Use an ISO date-time, e.g. 2026-12-07T09:30:00Z" });
    return undefined;
  }
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) {
    errors.push({ field, message: "Not a valid date-time" });
    return undefined;
  }
  return d;
}

// ── generateInvoice ──────────────────────────────────────────────────────────

export interface GenerateInvoiceInput {
  learnerId: string;
  termId: string;
  /** Optional ISO date; must be today or later. Defaults to the term's end date in the service. */
  dueDate?: string;
  note?: string; // schema field is Invoice.notes
  invoiceNumber?: string; // explicit number → CONFLICT when already taken
}

export interface NormalizedGenerateInvoiceInput {
  learnerId: string;
  termId: string;
  dueDate?: Date;
  notes?: string;
  invoiceNumber?: string;
}

export function validateGenerateInvoiceInput(
  raw: GenerateInvoiceInput,
): ValidationResult<NormalizedGenerateInvoiceInput> {
  const errors: FieldError[] = [];

  const learnerId = validateId(raw.learnerId, "learnerId", true, errors);
  const termId = validateId(raw.termId, "termId", true, errors);
  const dueDate = validateDueDate(raw.dueDate, "dueDate", errors);

  // Schema field is Invoice.notes; `note` is accepted as the API alias.
  const noteSource = raw.note;
  let notes: string | undefined;
  if (noteSource !== undefined && noteSource !== "") {
    const value = noteSource.trim();
    if (value.length > 500) {
      errors.push({ field: "notes", message: "Keep the note under 500 characters" });
    } else {
      notes = value;
    }
  }

  let invoiceNumber: string | undefined;
  if (raw.invoiceNumber !== undefined && raw.invoiceNumber !== "") {
    const value = raw.invoiceNumber.trim();
    if (!REFERENCE_PATTERN.test(value)) {
      errors.push({ field: "invoiceNumber", message: "Letters, numbers, dots, slashes and hyphens only" });
    } else {
      invoiceNumber = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { learnerId: learnerId!, termId: termId!, dueDate, notes, invoiceNumber } };
}

// ── recordPayment ────────────────────────────────────────────────────────────

export interface RecordPaymentInput {
  learnerId: string;
  amount: number;
  method: PaymentMethod;
  /** Required exactly when method is MPESA (M-Pesa receipt code, e.g. "SBK4QR7XYZ1"). */
  mpesaCode?: string;
  /** STK-initiated flows: the receipt code arrives later via the Safaricom callback. */
  stkInitiated?: boolean;
  paidAt?: string; // ISO date-time
  reference?: string; // internal reference; auto-generated PAY/<year>/<seq> when omitted
  payerName?: string; // defaults to the learner's full name in the service
  payerPhone?: string;
  notes?: string;
}

export interface NormalizedRecordPaymentInput {
  learnerId: string;
  amount: number;
  method: PaymentMethod;
  mpesaCode?: string;
  paidAt?: Date;
  reference?: string;
  payerName?: string;
  payerPhone?: string;
  notes?: string;
}

export function validateRecordPaymentInput(
  raw: RecordPaymentInput,
): ValidationResult<NormalizedRecordPaymentInput> {
  const errors: FieldError[] = [];

  const learnerId = validateId(raw.learnerId, "learnerId", true, errors);
  const amount = validateAmount(raw.amount, "amount", errors);

  let method: PaymentMethod | undefined;
  if (!PAYMENT_METHODS.includes(raw.method)) {
    errors.push({ field: "method", message: `Method must be one of: ${PAYMENT_METHODS.join(", ")}` });
  } else {
    method = raw.method;
  }

  // Business decision (strict mode, documented in CONTRACT.md): the M-Pesa
  // receipt code is REQUIRED exactly when method === MPESA, and its presence
  // with any other method is rejected - a code attached to CASH is a data
  // entry error we refuse rather than silently ignore.
  let mpesaCode: string | undefined;
  if (raw.mpesaCode !== undefined && raw.mpesaCode !== "") {
    if (method === "MPESA") {
      if (!MPESA_CODE_PATTERN.test(raw.mpesaCode.trim())) {
        errors.push({ field: "mpesaCode", message: "M-Pesa code is 8-15 uppercase letters or digits" });
      } else {
        mpesaCode = raw.mpesaCode.trim();
      }
    } else {
      errors.push({ field: "mpesaCode", message: "An M-Pesa code is only valid for MPESA payments" });
    }
  } else if (method === "MPESA" && raw.stkInitiated !== true) {
    // Manual MPESA entry needs the receipt now; STK-initiated payments get it
    // from the Safaricom callback (see billing/mpesa-flow.ts).
    errors.push({ field: "mpesaCode", message: "Enter the M-Pesa receipt code for MPESA payments" });
  }

  const paidAt = validatePaidAt(raw.paidAt, "paidAt", errors);

  let reference: string | undefined;
  if (raw.reference !== undefined && raw.reference !== "") {
    const value = raw.reference.trim();
    if (!REFERENCE_PATTERN.test(value)) {
      errors.push({ field: "reference", message: "Letters, numbers, dots, slashes and hyphens only" });
    } else {
      reference = value;
    }
  }

  let payerName: string | undefined;
  if (raw.payerName !== undefined && raw.payerName !== "") {
    const value = raw.payerName.trim().replace(/\s+/g, " ");
    if (value.length > 120) {
      errors.push({ field: "payerName", message: "Keep the payer name under 120 characters" });
    } else {
      payerName = value;
    }
  }

  let payerPhone: string | undefined;
  if (raw.payerPhone !== undefined && raw.payerPhone !== "") {
    const value = raw.payerPhone.trim();
    if (!/^\+?[\d\s\-()]{7,20}$/.test(value)) {
      errors.push({ field: "payerPhone", message: "Enter a valid phone number, e.g. 0712 345 678" });
    } else {
      payerPhone = value;
    }
  }

  let notes: string | undefined;
  if (raw.notes !== undefined && raw.notes !== "") {
    const value = raw.notes.trim();
    if (value.length > 500) {
      errors.push({ field: "notes", message: "Keep the note under 500 characters" });
    } else {
      notes = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { learnerId: learnerId!, amount: amount!, method: method!, mpesaCode, paidAt, reference, payerName, payerPhone, notes },
  };
}

// ── allocatePayment ──────────────────────────────────────────────────────────

export interface AllocatePaymentInput {
  paymentId: string;
  lines: Array<{ invoiceId: string; amount: number }>; // 1..20 lines, no duplicate invoiceIds
}

export interface NormalizedAllocatePaymentInput {
  paymentId: string;
  lines: Array<{ invoiceId: string; amount: number }>;
}

export function validateAllocatePaymentInput(
  raw: AllocatePaymentInput,
): ValidationResult<NormalizedAllocatePaymentInput> {
  const errors: FieldError[] = [];

  const paymentId = validateId(raw.paymentId, "paymentId", true, errors);
  const lines: Array<{ invoiceId: string; amount: number }> = [];

  if (!Array.isArray(raw.lines) || raw.lines.length === 0) {
    errors.push({ field: "lines", message: "Provide at least one allocation line" });
  } else if (raw.lines.length > 20) {
    errors.push({ field: "lines", message: "Split the allocation across at most 20 invoices" });
  } else {
    const seen = new Set<string>();
    raw.lines.forEach((line, index) => {
      const path = `lines[${index}]`;
      const invoiceId = validateId(line.invoiceId, `${path}.invoiceId`, true, errors);
      if (invoiceId) {
        if (seen.has(invoiceId)) {
          errors.push({ field: `${path}.invoiceId`, message: "Duplicate invoice in allocation lines" });
        }
        seen.add(invoiceId);
        lines.push({ invoiceId, amount: line.amount });
      }
      validateAmount(line.amount, `${path}.amount`, errors);
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { paymentId: paymentId!, lines } };
}

// ── issueReceipt ─────────────────────────────────────────────────────────────

export interface IssueReceiptInput {
  paymentId: string;
}

export function validateIssueReceiptInput(
  raw: IssueReceiptInput,
): ValidationResult<{ paymentId: string }> {
  const errors: FieldError[] = [];
  const paymentId = validateId(raw.paymentId, "paymentId", true, errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { paymentId: paymentId! } };
}
