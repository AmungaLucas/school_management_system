/**
 * SchoolManSys - school-structure validators (Document 22 §11.3).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`. Rules follow
 * the CBE school-structure models in prisma/schema.prisma: academic years carry
 * a 4-digit code, terms must sit inside their parent year's window, classes are
 * scoped to a year + education level, and timetable slots use school-local
 * "HH:mm" clock strings on day 1-5 (7 for Saturday schools).
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export type AcademicYearStatus = "PLANNED" | "ACTIVE" | "CLOSED";
export type AcademicTermStatus = "PLANNED" | "ACTIVE" | "CLOSED";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

// ── Input shapes (as accepted from the API layer) ────────────────────────────

export interface AcademicYearInput {
  code: string; // e.g. "2026"
  name: string;
  startDate: string; // ISO date (YYYY-MM-DD)
  endDate: string; // ISO date, strictly after startDate
}

export interface TermInput {
  academicYearId: string;
  code: string; // e.g. "2026-T1"
  name: string;
  startDate: string;
  endDate: string;
}

export interface EducationLevelInput {
  code: string; // e.g. "G4"
  name: string; // e.g. "Grade 4"
  sequence: number; // ordering, >= 1
}

export interface ClassInput {
  name: string; // e.g. "Grade 4 - Blue" (<= 60 chars)
  academicYearId: string;
  educationLevelId: string;
  stream?: string;
  capacity?: number;
  campusId?: string;
  classTeacherStaffId?: string;
}

export interface LearningAreaInput {
  code: string; // e.g. "MATH-G4"
  name: string; // e.g. "Mathematics"
  educationLevelId?: string;
  isCore?: boolean;
}

export interface TimetableSlotInput {
  slotId?: string; // present → replace that existing slot (upsert)
  termId: string;
  classGroupId: string;
  learningAreaId: string;
  staffId?: string;
  dayOfWeek: number; // 1=Mon … 5=Fri, 7=Saturday schools
  startTime: string; // "08:00" (HH:mm, school-local)
  endTime: string;
  classroom?: string;
}

// ── Normalized shapes (as handed to the service) ─────────────────────────────

export interface NormalizedAcademicYearInput {
  code: string;
  name: string;
  startDate: Date;
  endDate: Date;
}

export interface NormalizedTermInput {
  academicYearId: string;
  code: string;
  name: string;
  startDate: Date;
  endDate: Date;
}

export interface NormalizedEducationLevelInput {
  code: string;
  name: string;
  sequence: number;
}

export interface NormalizedClassInput {
  name: string;
  academicYearId: string;
  educationLevelId: string;
  stream?: string;
  capacity?: number;
  campusId?: string;
  classTeacherStaffId?: string;
}

export interface NormalizedLearningAreaInput {
  code: string;
  name: string;
  educationLevelId?: string;
  isCore: boolean;
}

export interface NormalizedTimetableSlotInput {
  slotId?: string;
  termId: string;
  classGroupId: string;
  learningAreaId: string;
  staffId?: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  classroom?: string;
}

const YEAR_CODE_PATTERN = /^\d{4}$/;
const CODE_PATTERN = /^[\w.\-/]{1,40}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY_CODES = [1, 2, 3, 4, 5, 7]; // 6 unused; 7 = Saturday schools

function cleanText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.trim().replace(/\s+/g, " ") || undefined;
}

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

function validateCode(
  raw: string | undefined,
  field: string,
  errors: FieldError[],
  pattern: RegExp = CODE_PATTERN,
  message = "Letters, numbers, dots, slashes, hyphens and underscores only (max 40)",
): string | undefined {
  const value = cleanText(raw);
  if (!value) {
    errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (!pattern.test(value)) {
    errors.push({ field, message });
    return undefined;
  }
  return value;
}

function validateShortName(
  raw: string | undefined,
  field: string,
  max: number,
  errors: FieldError[],
  required = true,
): string | undefined {
  const value = cleanText(raw);
  if (!value) {
    if (required) errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (value.length > max) {
    errors.push({ field, message: `Keep it under ${max} characters` });
    return undefined;
  }
  return value;
}

/** Integer strictly inside [min, max]; undefined (with an error) otherwise. */
function validateInt(
  raw: number | string | undefined,
  field: string,
  min: number,
  max: number,
  errors: FieldError[],
  required: boolean,
): number | undefined {
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (raw === undefined || raw === null || raw === "" || value === undefined || Number.isNaN(value)) {
    if (required) errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (!Number.isInteger(value)) {
    errors.push({ field, message: "Enter a whole number" });
    return undefined;
  }
  if (value < min || value > max) {
    errors.push({ field, message: `Must be between ${min} and ${max}` });
    return undefined;
  }
  return value;
}

/** Cross-field rule shared by year and term: endDate strictly after startDate. */
function checkStrictOrder(startDate: Date | undefined, endDate: Date | undefined, errors: FieldError[]): void {
  if (startDate && endDate && endDate.getTime() - startDate.getTime() <= 0) {
    errors.push({ field: "endDate", message: "End date must be after the start date" });
  }
}

// ── Academic year ────────────────────────────────────────────────────────────

export function validateAcademicYearInput(
  raw: AcademicYearInput,
): ValidationResult<NormalizedAcademicYearInput> {
  const errors: FieldError[] = [];

  const code = validateCode(raw.code, "code", errors, YEAR_CODE_PATTERN, "Use a 4-digit year code, e.g. 2026");
  const name = validateShortName(raw.name, "name", 80, errors);
  const startDate = parseIsoDate(raw.startDate, "startDate", errors);
  const endDate = parseIsoDate(raw.endDate, "endDate", errors);
  checkStrictOrder(startDate, endDate, errors);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { code: code!, name: name!, startDate: startDate!, endDate: endDate! } };
}

// ── Academic term (validated against its parent year's window) ───────────────

/** The parent year window the service resolves through SchoolStructureDb.findAcademicYearById. */
export interface ParentYearWindow {
  code: string;
  startDate: Date;
  endDate: Date;
}

export function validateTermInput(
  raw: TermInput,
  parentYear: ParentYearWindow,
): ValidationResult<NormalizedTermInput> {
  const errors: FieldError[] = [];

  const academicYearId = cleanText(raw.academicYearId);
  if (!academicYearId) errors.push({ field: "academicYearId", message: "Select the academic year this term belongs to" });

  const code = validateCode(raw.code, "code", errors);
  const name = validateShortName(raw.name, "name", 80, errors);
  const startDate = parseIsoDate(raw.startDate, "startDate", errors);
  const endDate = parseIsoDate(raw.endDate, "endDate", errors);
  checkStrictOrder(startDate, endDate, errors);

  // A term must sit inside its parent year (inclusive bounds).
  if (startDate && startDate.getTime() < parentYear.startDate.getTime()) {
    errors.push({ field: "startDate", message: `Term cannot start before year ${parentYear.code} begins` });
  }
  if (endDate && endDate.getTime() > parentYear.endDate.getTime()) {
    errors.push({ field: "endDate", message: `Term cannot end after year ${parentYear.code} ends` });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      academicYearId: academicYearId!,
      code: code!,
      name: name!,
      startDate: startDate!,
      endDate: endDate!,
    },
  };
}

// ── Education level ──────────────────────────────────────────────────────────

export function validateEducationLevelInput(
  raw: EducationLevelInput,
): ValidationResult<NormalizedEducationLevelInput> {
  const errors: FieldError[] = [];

  const code = validateCode(raw.code, "code", errors);
  const name = validateShortName(raw.name, "name", 80, errors);
  const sequence = validateInt(raw.sequence, "sequence", 1, 99, errors, true);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { code: code!, name: name!, sequence: sequence! } };
}

// ── Class group ──────────────────────────────────────────────────────────────

export function validateClassInput(raw: ClassInput): ValidationResult<NormalizedClassInput> {
  const errors: FieldError[] = [];

  const name = validateShortName(raw.name, "name", 60, errors);
  const academicYearId = cleanText(raw.academicYearId);
  if (!academicYearId) errors.push({ field: "academicYearId", message: "Select the academic year" });
  const educationLevelId = cleanText(raw.educationLevelId);
  if (!educationLevelId) errors.push({ field: "educationLevelId", message: "Select the education level" });
  const stream = validateShortName(raw.stream, "stream", 40, errors, false);
  const capacity = validateInt(raw.capacity, "capacity", 1, 200, errors, false);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name: name!,
      academicYearId: academicYearId!,
      educationLevelId: educationLevelId!,
      stream,
      capacity,
    },
  };
}

// ── Learning area ────────────────────────────────────────────────────────────

export function validateLearningAreaInput(
  raw: LearningAreaInput,
): ValidationResult<NormalizedLearningAreaInput> {
  const errors: FieldError[] = [];

  const code = validateCode(raw.code, "code", errors);
  const name = validateShortName(raw.name, "name", 80, errors);
  const educationLevelId = cleanText(raw.educationLevelId);
  let isCore = true; // schema default
  if (raw.isCore !== undefined) {
    if (typeof raw.isCore !== "boolean") {
      errors.push({ field: "isCore", message: "isCore must be true or false" });
    } else {
      isCore = raw.isCore;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { code: code!, name: name!, educationLevelId, isCore } };
}

// ── Timetable slot ───────────────────────────────────────────────────────────

export function validateTimetableSlotInput(
  raw: TimetableSlotInput,
): ValidationResult<NormalizedTimetableSlotInput> {
  const errors: FieldError[] = [];

  const slotId = cleanText(raw.slotId);
  const termId = cleanText(raw.termId);
  if (!termId) errors.push({ field: "termId", message: "Select the term" });
  const classGroupId = cleanText(raw.classGroupId);
  if (!classGroupId) errors.push({ field: "classGroupId", message: "Select the class" });
  const learningAreaId = cleanText(raw.learningAreaId);
  if (!learningAreaId) errors.push({ field: "learningAreaId", message: "Select the learning area" });

  let staffId = cleanText(raw.staffId);
  if (staffId === "") staffId = undefined;

  const dayOfWeek = validateInt(raw.dayOfWeek, "dayOfWeek", 1, 7, errors, true);
  if (dayOfWeek !== undefined && !DAY_CODES.includes(dayOfWeek)) {
    errors.push({ field: "dayOfWeek", message: "Use 1-5 for Monday-Friday, or 7 for Saturday schools" });
  }

  const startTime = cleanText(raw.startTime);
  if (!startTime || !TIME_PATTERN.test(startTime)) {
    errors.push({ field: "startTime", message: "Use the 24-hour HH:mm format, e.g. 08:00" });
  }
  const endTime = cleanText(raw.endTime);
  if (!endTime || !TIME_PATTERN.test(endTime)) {
    errors.push({ field: "endTime", message: "Use the 24-hour HH:mm format, e.g. 09:00" });
  }
  // "HH:mm" strings compare lexicographically; strict inequality enforces the
  // half-open interval [start, end) used by the conflict detector.
  if (startTime && endTime && TIME_PATTERN.test(startTime) && TIME_PATTERN.test(endTime)) {
    if (startTime >= endTime) {
      errors.push({ field: "endTime", message: "End time must be after the start time" });
    }
  }

  const classroom = validateShortName(raw.classroom, "classroom", 60, errors, false);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      slotId,
      termId: termId!,
      classGroupId: classGroupId!,
      learningAreaId: learningAreaId!,
      staffId,
      dayOfWeek: dayOfWeek!,
      startTime: startTime!,
      endTime: endTime!,
      classroom,
    },
  };
}
