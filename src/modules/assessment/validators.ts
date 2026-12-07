/**
 * SchoolManSys - assessment validators (Document 22 §11.7).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`. Rules:
 *   - period dates are ISO calendar dates, endDate strictly after startDate,
 *     and both must fall inside the term's date range (the service checks the
 *     range via the Db's findTerm - a validator has no database access);
 *   - scores are numbers 0-100 with at most 2 decimal places (the Prisma
 *     adapter maps them to Decimal(7,2));
 *   - free-text comments are capped at 300 characters.
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}\p{M}'’\-/,.()& ]*$/u;
const ID_PATTERN = /^[\w:.\-]{1,40}$/;
const MAX_COMMENT_LENGTH = 300;

function parseIsoDate(raw: string | undefined, field: string, errors: FieldError[]): Date | undefined {
  if (raw === undefined || raw === "") {
    errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (!ISO_DATE_PATTERN.test(raw)) {
    errors.push({ field, message: "Use the YYYY-MM-DD date format" });
    return undefined;
  }
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) {
    errors.push({ field, message: "Not a valid calendar date" });
    return undefined;
  }
  return d;
}

function validateId(raw: string | undefined, field: string, errors: FieldError[]): string | undefined {
  const value = raw?.trim();
  if (!value) {
    errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (!ID_PATTERN.test(value)) {
    errors.push({ field, message: "Not a valid id" });
    return undefined;
  }
  return value;
}

// ── Create assessment period ─────────────────────────────────────────────────

export interface CreatePeriodInput {
  termId: string;
  name: string; // e.g. "Opener Assessment", "Mid Term"
  startDate: string; // ISO date (YYYY-MM-DD)
  endDate: string; // ISO date, after startDate
}

export interface NormalizedCreatePeriodInput {
  termId: string;
  name: string;
  startDate: Date;
  endDate: Date;
}

export function validateCreatePeriodInput(
  raw: CreatePeriodInput,
): ValidationResult<NormalizedCreatePeriodInput> {
  const errors: FieldError[] = [];

  const termId = validateId(raw?.termId, "termId", errors);

  const name = raw?.name?.trim().replace(/\s+/g, " ");
  if (!name) {
    errors.push({ field: "name", message: "Give the assessment period a name" });
  } else if (name.length > 80) {
    errors.push({ field: "name", message: "Keep the name under 80 characters" });
  } else if (!NAME_PATTERN.test(name)) {
    errors.push({ field: "name", message: "Letters, numbers and basic punctuation only" });
  }

  const startDate = parseIsoDate(raw?.startDate, "startDate", errors);
  const endDate = parseIsoDate(raw?.endDate, "endDate", errors);
  if (startDate && endDate && endDate.getTime() <= startDate.getTime()) {
    errors.push({ field: "endDate", message: "endDate must be after startDate" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { termId: termId!, name: name!, startDate: startDate!, endDate: endDate! } };
}

// ── Enter a mark ─────────────────────────────────────────────────────────────

export interface EnterMarkInput {
  learnerId: string;
  learningAreaId: string;
  periodId: string;
  /** 0-100, at most 2 decimal places; stored as Decimal(7,2) by the adapter. */
  score: number;
  /** Optional free text; stored in AssessmentRecord.remarks (≤ 300 chars). */
  comment?: string;
}

export interface NormalizedEnterMarkInput {
  learnerId: string;
  learningAreaId: string;
  periodId: string;
  score: number;
  comment?: string;
}

export function validateEnterMarkInput(
  raw: EnterMarkInput,
): ValidationResult<NormalizedEnterMarkInput> {
  const errors: FieldError[] = [];

  const learnerId = validateId(raw?.learnerId, "learnerId", errors);
  const learningAreaId = validateId(raw?.learningAreaId, "learningAreaId", errors);
  const periodId = validateId(raw?.periodId, "periodId", errors);

  let score: number | undefined;
  if (typeof raw?.score !== "number" || !Number.isFinite(raw.score)) {
    errors.push({ field: "score", message: "Score must be a number between 0 and 100" });
  } else if (raw.score < 0 || raw.score > 100) {
    errors.push({ field: "score", message: "Score must be between 0 and 100" });
  } else if (Math.abs(raw.score * 100 - Math.round(raw.score * 100)) > 1e-9) {
    errors.push({ field: "score", message: "Score can have at most 2 decimal places" });
  } else {
    score = raw.score;
  }

  let comment: string | undefined;
  if (raw?.comment !== undefined && raw.comment !== "") {
    const value = raw.comment.trim();
    if (value.length > MAX_COMMENT_LENGTH) {
      errors.push({ field: "comment", message: `Keep the comment under ${MAX_COMMENT_LENGTH} characters` });
    } else {
      comment = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { learnerId: learnerId!, learningAreaId: learningAreaId!, periodId: periodId!, score: score!, comment },
  };
}

// ── Report / grid filter (learnerId or classGroupId + periodId) ──────────────

export interface ReportFilterInput {
  /** One learner's report (used by GET /reports/learners/:learnerId). */
  learnerId?: string;
  /** One class's marks grid (used by GET /records). */
  classGroupId?: string;
  periodId: string;
}

export interface NormalizedReportFilter {
  learnerId?: string;
  classGroupId?: string;
  periodId: string;
}

export function validateReportFilter(
  raw: ReportFilterInput,
): ValidationResult<NormalizedReportFilter> {
  const errors: FieldError[] = [];

  const periodId = validateId(raw?.periodId, "periodId", errors);
  const learnerId = raw?.learnerId?.trim() || undefined;
  const classGroupId = raw?.classGroupId?.trim() || undefined;
  if (!learnerId && !classGroupId) {
    errors.push({ field: "learnerId", message: "Provide learnerId or classGroupId together with periodId" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { learnerId, classGroupId, periodId: periodId! } };
}
