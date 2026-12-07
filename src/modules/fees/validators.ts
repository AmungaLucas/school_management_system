/**
 * SchoolManSys - fees module validators (Document 10, Document 22 §11.9).
 *
 * Pure functions, no runtime dependencies: each input yields either a
 * normalized value or per-field errors the API envelope forwards as
 * `fieldErrors`. Money rules follow the schema convention "Money is
 * Decimal(14,2), never Float": amounts are plain numbers in this layer with
 * at most 2 decimal places, verified with Math.round(x * 100) / 100 === x;
 * the Prisma adapter maps them to Prisma.Decimal(14,2) columns.
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export interface FeeCategoryInput {
  code: string;
  name: string;
  description?: string;
}

export interface NormalizedFeeCategoryInput {
  code: string;
  name: string;
  description?: string;
}

export interface FeeStructureInput {
  name: string;
  termId: string;
  classGroupId: string;
  campusId?: string;
  notes?: string;
}

export interface NormalizedFeeStructureInput {
  name: string;
  termId: string;
  classGroupId: string;
  campusId?: string;
  notes?: string;
}

export interface FeeStructureItemInput {
  name: string;
  amount: number;
  feeCategoryId?: string;
  sortOrder?: number;
  isMandatory?: boolean;
}

export interface NormalizedFeeStructureItemInput {
  name: string;
  amount: number;
  feeCategoryId?: string;
  sortOrder?: number;
  isMandatory?: boolean;
}

export interface FeeAssignmentInput {
  learnerId: string;
  feeStructureId: string;
  overrideAmount?: number;
  startDate: string; // ISO date (YYYY-MM-DD)
  endDate?: string; // ISO date, must be after startDate
}

export interface NormalizedFeeAssignmentInput {
  learnerId: string;
  feeStructureId: string;
  overrideAmount?: number;
  startDate: string;
  endDate?: string;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

/** Round to money (2 decimal places) - apply after every addition, no float drift. */
export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

const CODE_PATTERN = /^[\w./-]+$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/** Amounts must be finite numbers ≥ 0 with at most 2 decimal places. */
function validateAmount(raw: unknown, field: string, errors: FieldError[]): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    errors.push({ field, message: "Amount must be a number" });
    return undefined;
  }
  if (raw < 0) {
    errors.push({ field, message: "Amount cannot be negative" });
    return undefined;
  }
  if (Math.round(raw * 100) / 100 !== raw) {
    errors.push({ field, message: "Use at most 2 decimal places" });
    return undefined;
  }
  return raw;
}

function normalizeIsoDate(
  raw: string | undefined,
  field: string,
  required: boolean,
  errors: FieldError[],
): string | undefined {
  if (raw === undefined || raw === "") {
    if (required) errors.push({ field, message: "This field is required" });
    return undefined;
  }
  const value = raw.trim();
  if (!ISO_DATE_PATTERN.test(value)) {
    errors.push({ field, message: "Use the YYYY-MM-DD date format" });
    return undefined;
  }
  if (Number.isNaN(new Date(`${value}T00:00:00Z`).getTime())) {
    errors.push({ field, message: "Not a valid calendar date" });
    return undefined;
  }
  return value;
}

export function validateFeeCategoryInput(
  raw: FeeCategoryInput,
): ValidationResult<NormalizedFeeCategoryInput> {
  const errors: FieldError[] = [];

  const code = raw.code?.trim();
  if (!code) {
    errors.push({ field: "code", message: "This field is required" });
  } else if (code.length > 30) {
    errors.push({ field: "code", message: "Keep the code under 30 characters" });
  } else if (!CODE_PATTERN.test(code)) {
    errors.push({ field: "code", message: "Letters, numbers, dots, slashes, hyphens and underscores only" });
  }

  const name = raw.name?.trim();
  if (!name) {
    errors.push({ field: "name", message: "This field is required" });
  } else if (name.length > 80) {
    errors.push({ field: "name", message: "Keep the name under 80 characters" });
  }

  let description: string | undefined;
  if (raw.description !== undefined && raw.description !== "") {
    const value = raw.description.trim();
    if (value.length > 500) {
      errors.push({ field: "description", message: "Keep the description under 500 characters" });
    } else {
      description = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { code: code!, name: name!, description } };
}

export function validateFeeStructureInput(
  raw: FeeStructureInput,
): ValidationResult<NormalizedFeeStructureInput> {
  const errors: FieldError[] = [];

  const name = raw.name?.trim();
  if (!name) {
    errors.push({ field: "name", message: "This field is required" });
  } else if (name.length > 100) {
    errors.push({ field: "name", message: "Keep the name under 100 characters" });
  }

  const termId = raw.termId?.trim();
  if (!termId || termId.length > 40) {
    errors.push({ field: "termId", message: "Select the term the structure bills for" });
  }

  const classGroupId = raw.classGroupId?.trim();
  if (!classGroupId || classGroupId.length > 40) {
    errors.push({ field: "classGroupId", message: "Select the class the structure bills for" });
  }

  let campusId: string | undefined;
  if (raw.campusId !== undefined && raw.campusId !== "") {
    const value = raw.campusId.trim();
    if (value.length > 40) {
      errors.push({ field: "campusId", message: "Invalid campus selection" });
    } else {
      campusId = value;
    }
  }

  let notes: string | undefined;
  if (raw.notes !== undefined && raw.notes !== "") {
    const value = raw.notes.trim();
    if (value.length > 500) {
      errors.push({ field: "notes", message: "Keep the notes under 500 characters" });
    } else {
      notes = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { name: name!, termId: termId!, classGroupId: classGroupId!, campusId, notes } };
}

export function validateFeeStructureItemInput(
  raw: FeeStructureItemInput,
): ValidationResult<NormalizedFeeStructureItemInput> {
  const errors: FieldError[] = [];

  const name = raw.name?.trim();
  if (!name) {
    errors.push({ field: "name", message: "This field is required" });
  } else if (name.length > 100) {
    errors.push({ field: "name", message: "Keep the name under 100 characters" });
  }

  const amount = validateAmount(raw.amount, "amount", errors);

  let feeCategoryId: string | undefined;
  if (raw.feeCategoryId !== undefined && raw.feeCategoryId !== "") {
    const value = raw.feeCategoryId.trim();
    if (value.length > 40) {
      errors.push({ field: "feeCategoryId", message: "Invalid fee category selection" });
    } else {
      feeCategoryId = value;
    }
  }

  let sortOrder: number | undefined;
  if (raw.sortOrder !== undefined) {
    if (!Number.isInteger(raw.sortOrder) || raw.sortOrder < 0) {
      errors.push({ field: "sortOrder", message: "Sort order must be a whole number of 0 or more" });
    } else {
      sortOrder = raw.sortOrder;
    }
  }

  if (raw.isMandatory !== undefined && typeof raw.isMandatory !== "boolean") {
    errors.push({ field: "isMandatory", message: "isMandatory must be true or false" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name: name!,
      amount: amount!,
      feeCategoryId,
      sortOrder,
      isMandatory: raw.isMandatory === undefined ? undefined : raw.isMandatory,
    },
  };
}

export function validateFeeAssignmentInput(
  raw: FeeAssignmentInput,
): ValidationResult<NormalizedFeeAssignmentInput> {
  const errors: FieldError[] = [];

  const learnerId = raw.learnerId?.trim();
  if (!learnerId || learnerId.length > 40) {
    errors.push({ field: "learnerId", message: "Learner id is required" });
  }

  const feeStructureId = raw.feeStructureId?.trim();
  if (!feeStructureId || feeStructureId.length > 40) {
    errors.push({ field: "feeStructureId", message: "Fee structure id is required" });
  }

  let overrideAmount: number | undefined;
  if (raw.overrideAmount !== undefined && raw.overrideAmount !== null) {
    overrideAmount = validateAmount(raw.overrideAmount, "overrideAmount", errors);
  }

  const startDate = normalizeIsoDate(raw.startDate, "startDate", true, errors);
  const endDate = normalizeIsoDate(raw.endDate, "endDate", false, errors);
  if (startDate && endDate && new Date(`${endDate}T00:00:00Z`).getTime() <= new Date(`${startDate}T00:00:00Z`).getTime()) {
    errors.push({ field: "endDate", message: "End date must be after the start date" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      learnerId: learnerId!,
      feeStructureId: feeStructureId!,
      overrideAmount,
      startDate: startDate!,
      endDate,
    },
  };
}
