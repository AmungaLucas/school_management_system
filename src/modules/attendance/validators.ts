/**
 * SchoolManSys - attendance validators (Document 08, Document 22 §11.8).
 *
 * Pure functions, no dependencies: each input yields either a normalized
 * value or per-field errors the API envelope forwards as `fieldErrors`.
 * Kenya-specific rules: register dates are Kenyan school-day ISO dates
 * (YYYY-MM-DD, never in the future — Kenya is UTC+3 all year, so "today"
 * is computed against that offset); note/reason texts are capped at 500
 * characters. Identifier-style ids are non-empty and ≤ 40 characters.
 *
 * Naming note: the API speaks of a mark "note"; the AttendanceRecord schema
 * column is `reason`. Validators accept `note` (marks) and `note`/`reason`
 * (corrections); the service maps both onto the record's `reason` column.
 */
import type { FieldError } from "../../lib/tenancy/errors.ts";

// ── Status unions (mirror the Prisma enums) ──────────────────────────────────

export type SessionStatus = "PENDING" | "IN_PROGRESS" | "COMPLETED";
export type AttendanceMarkStatus = "PRESENT" | "ABSENT" | "LATE" | "EXCUSED";

const MARK_STATUSES: AttendanceMarkStatus[] = ["PRESENT", "ABSENT", "LATE", "EXCUSED"];

// ── Input / normalized shapes ────────────────────────────────────────────────

export interface CreateSessionInput {
  classGroupId: string;
  /** Kenyan school-day ISO date, YYYY-MM-DD. */
  sessionDate: string;
  /** Optional note; the MVP schema has no session-note column (see CONTRACT). */
  note?: string;
}

export interface NormalizedCreateSessionInput {
  classGroupId: string;
  sessionDate: Date;
  note?: string;
}

export interface TakeRegisterInput {
  sessionId: string;
  marks: Array<{ learnerId: string; status: AttendanceMarkStatus; note?: string }>;
}

export interface NormalizedTakeRegisterInput {
  sessionId: string;
  marks: Array<{ learnerId: string; status: AttendanceMarkStatus; note?: string }>;
}

export interface UpdateRecordInput {
  recordId: string;
  status: AttendanceMarkStatus;
  note?: string;
  /** Correction reason; required by the service when the session is COMPLETED. */
  reason?: string;
}

export interface NormalizedUpdateRecordInput {
  recordId: string;
  status: AttendanceMarkStatus;
  note?: string;
  reason?: string;
}

export interface SessionFilterInput {
  classGroupId?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface NormalizedSessionFilterInput {
  classGroupId?: string;
  dateFrom?: Date;
  dateTo?: Date;
}

export interface ReportFilterInput {
  classGroupId: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface NormalizedReportFilterInput {
  classGroupId: string;
  dateFrom?: Date;
  dateTo?: Date;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

// ── Shared helpers ───────────────────────────────────────────────────────────

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MAX_TEXT_LENGTH = 500;
const MAX_ID_LENGTH = 40;

function validateId(
  raw: string | undefined,
  field: string,
  message: string,
  errors: FieldError[],
): string | undefined {
  const value = raw?.trim();
  if (!value || value.length > MAX_ID_LENGTH) {
    errors.push({ field, message });
    return undefined;
  }
  return value;
}

/** Kenya is UTC+3 all year, with no DST: "today" is UTC shifted +3h. */
export function kenyaTodayIso(now: Date = new Date()): string {
  return new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * Parse a Kenyan school-day date. Returns undefined (with an error pushed)
 * unless the value is a real calendar date in YYYY-MM-DD form.
 */
function parseKenyanDate(raw: string | undefined, field: string, errors: FieldError[]): Date | undefined {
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
  return d;
}

/** Free text (note / reason): trim, drop empties, cap length. */
function cleanText(raw: string | undefined, field: string, errors: FieldError[]): string | undefined {
  if (raw === undefined) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length > MAX_TEXT_LENGTH) {
    errors.push({ field, message: "Keep the text under 500 characters" });
    return undefined;
  }
  return value;
}

/** Shared date-range parsing: optional bounds, dateTo never before dateFrom. */
function parseDateRange(
  dateFrom: string | undefined,
  dateTo: string | undefined,
  errors: FieldError[],
): { dateFrom?: Date; dateTo?: Date } {
  const from = parseKenyanDate(dateFrom, "dateFrom", errors);
  const to = parseKenyanDate(dateTo, "dateTo", errors);
  if (from && to && to.getTime() < from.getTime()) {
    errors.push({ field: "dateTo", message: "dateTo must not be before dateFrom" });
  }
  return { dateFrom: from, dateTo: to };
}

// ── Validators ───────────────────────────────────────────────────────────────

/** Create a daily register session for one class on one school day. */
export function validateCreateSessionInput(
  raw: CreateSessionInput,
): ValidationResult<NormalizedCreateSessionInput> {
  const errors: FieldError[] = [];

  const classGroupId = validateId(raw.classGroupId, "classGroupId", "Select the class the register is for", errors);
  const sessionDate = parseKenyanDate(raw.sessionDate, "sessionDate", errors);
  if (sessionDate === undefined && !errors.some((e) => e.field === "sessionDate")) {
    errors.push({ field: "sessionDate", message: "The register date is required" });
  } else if (sessionDate && sessionDate.toISOString().slice(0, 10) > kenyaTodayIso()) {
    errors.push({ field: "sessionDate", message: "The register date cannot be in the future" });
  }
  const note = cleanText(raw.note, "note", errors);

  if (errors.length > 0 || !classGroupId || !sessionDate) return { ok: false, errors };
  return { ok: true, value: { classGroupId, sessionDate, note } };
}

/** Start or complete a session addressed by id (POST .../start, .../complete). */
export function validateSessionIdInput(
  raw: { sessionId: string },
): ValidationResult<{ sessionId: string }> {
  const errors: FieldError[] = [];
  const sessionId = validateId(raw.sessionId, "sessionId", "Session id is required", errors);
  if (errors.length > 0 || !sessionId) return { ok: false, errors };
  return { ok: true, value: { sessionId } };
}

/** Bulk register marks for one session. */
export function validateTakeRegisterInput(
  raw: TakeRegisterInput,
): ValidationResult<NormalizedTakeRegisterInput> {
  const errors: FieldError[] = [];

  const sessionId = validateId(raw.sessionId, "sessionId", "Session id is required", errors);

  const marks: NormalizedTakeRegisterInput["marks"] = [];
  if (!Array.isArray(raw.marks) || raw.marks.length === 0) {
    errors.push({ field: "marks", message: "Submit at least one learner mark" });
  } else {
    const seen = new Set<string>();
    raw.marks.forEach((mark, index) => {
      const path = `marks[${index}]`;
      const learnerId = validateId(mark.learnerId, `${path}.learnerId`, "Learner id is required", errors);
      if (learnerId) {
        if (seen.has(learnerId)) {
          errors.push({ field: `${path}.learnerId`, message: "Each learner may appear only once per register" });
        }
        seen.add(learnerId);
      }
      if (!MARK_STATUSES.includes(mark.status)) {
        errors.push({ field: `${path}.status`, message: `Status must be one of: ${MARK_STATUSES.join(", ")}` });
      }
      const note = cleanText(mark.note, `${path}.note`, errors);
      if (learnerId && MARK_STATUSES.includes(mark.status)) {
        marks.push({ learnerId, status: mark.status, note });
      }
    });
  }

  if (errors.length > 0 || !sessionId) return { ok: false, errors };
  return { ok: true, value: { sessionId, marks } };
}

/** Correct one attendance record. The service enforces the reason rule. */
export function validateUpdateRecordInput(
  raw: UpdateRecordInput,
): ValidationResult<NormalizedUpdateRecordInput> {
  const errors: FieldError[] = [];

  const recordId = validateId(raw.recordId, "recordId", "Record id is required", errors);
  if (!MARK_STATUSES.includes(raw.status)) {
    errors.push({ field: "status", message: `Status must be one of: ${MARK_STATUSES.join(", ")}` });
  }
  const note = cleanText(raw.note, "note", errors);
  const reason = cleanText(raw.reason, "reason", errors);

  if (errors.length > 0 || !recordId) return { ok: false, errors };
  return { ok: true, value: { recordId, status: raw.status, note, reason } };
}

/** Session list filter: everything optional (GET /api/attendance/sessions). */
export function validateSessionFilterInput(
  raw: SessionFilterInput,
): ValidationResult<NormalizedSessionFilterInput> {
  const errors: FieldError[] = [];
  let classGroupId: string | undefined;
  if (raw.classGroupId !== undefined && raw.classGroupId !== "") {
    classGroupId = validateId(raw.classGroupId, "classGroupId", "Unknown class filter", errors);
  }
  const range = parseDateRange(raw.dateFrom, raw.dateTo, errors);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { classGroupId, ...range } };
}

/** Report filter: classGroupId is required (reports are per class). */
export function validateReportFilterInput(
  raw: ReportFilterInput,
): ValidationResult<NormalizedReportFilterInput> {
  const errors: FieldError[] = [];
  const classGroupId = validateId(raw.classGroupId, "classGroupId", "Select the class to report on", errors);
  const range = parseDateRange(raw.dateFrom, raw.dateTo, errors);
  if (errors.length > 0 || !classGroupId) return { ok: false, errors };
  return { ok: true, value: { classGroupId, ...range } };
}
