/**
 * SchoolManSys - admissions validators (Document 06, Document 22 §11.5).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`. Kenya-
 * specific rules: Kenyan mobile numbers normalized to +2547XXXXXXXX /
 * +2541XXXXXXXX (same helper rules as the learners module), applicant names
 * are letters-only ≤ 80 chars, applicant age 2-21 at application.
 *
 * Field names mirror prisma/schema.prisma exactly: AdmissionEnquiry carries
 * `enquirerName` / `phoneNumber` / `notes` / `nextFollowUpAt`,
 * AdmissionDecision carries `decision` / `notes` / `decidedAt`.
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export type EnquirySource = "WALK_IN" | "PHONE" | "WHATSAPP" | "WEBSITE" | "REFERRAL" | "OTHER";
export type EnquiryStatus = "NEW" | "FOLLOW_UP" | "CONVERTED" | "CLOSED";
export type ApplicationStatus =
  | "RECEIVED"
  | "UNDER_REVIEW"
  | "INTERVIEW_SCHEDULED"
  | "WAITLISTED"
  | "ACCEPTED"
  | "REJECTED"
  | "WITHDRAWN";
/**
 * Row-level application status. "CONVERTED" is NOT in the Prisma
 * ApplicationStatus enum yet - it is the status set on conversion (see the
 * schema-gap note in service.ts / CONTRACT.md).
 */
export type ApplicationRowStatus = ApplicationStatus | "CONVERTED";
/** A recorded decision can never be RECEIVED (that is the initial state). */
export type DecisionStatus =
  | "UNDER_REVIEW"
  | "INTERVIEW_SCHEDULED"
  | "WAITLISTED"
  | "ACCEPTED"
  | "REJECTED"
  | "WITHDRAWN";
export type Gender = "MALE" | "FEMALE" | "OTHER";

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: FieldError[] };

// ── Enquiry inputs ───────────────────────────────────────────────────────────

export interface CreateEnquiryInput {
  enquirerName: string;
  phoneNumber: string;
  email?: string;
  learnerName?: string;
  educationLevelId?: string;
  source?: EnquirySource;
  notes?: string;
  nextFollowUpAt?: string; // ISO date (YYYY-MM-DD)
}

export interface NormalizedEnquiryInput {
  enquirerName: string;
  phoneNumber: string;
  email?: string;
  learnerName?: string;
  educationLevelId?: string;
  source: EnquirySource;
  notes?: string;
  nextFollowUpAt?: Date;
}

export interface ProgressEnquiryInput {
  enquiryId: string;
  status: Exclude<EnquiryStatus, "NEW">; // FOLLOW_UP | CONVERTED | CLOSED
}

// ── Application inputs ───────────────────────────────────────────────────────

export interface CreateApplicationInput {
  firstName: string;
  middleName?: string;
  lastName: string;
  dateOfBirth: string; // ISO date (YYYY-MM-DD); age 2-21 at application
  gender: Gender;
  educationLevelId: string;
  academicYearId: string;
  /** Class the applicant would join; must exist in the tenant (drives conversion). */
  targetClassGroupId: string;
  guardianName: string;
  guardianPhone: string;
  /** Enquiry that produced this application; that enquiry is set to CONVERTED. */
  enquiryId?: string;
  previousSchool?: string;
}

export interface NormalizedApplicationInput {
  firstName: string;
  middleName?: string;
  lastName: string;
  dateOfBirth: Date;
  gender: Gender;
  educationLevelId: string;
  academicYearId: string;
  targetClassGroupId: string;
  guardianName: string;
  guardianPhone: string;
  enquiryId?: string;
  previousSchool?: string;
}

// ── Decision inputs ──────────────────────────────────────────────────────────

export interface DecideApplicationInput {
  decision: DecisionStatus;
  notes?: string; // ≤ 300 chars
  decidedAt?: string; // ISO date (YYYY-MM-DD)
  decidedByUserId?: string;
}

export interface NormalizedDecisionInput {
  decision: DecisionStatus;
  notes?: string;
  decidedAt?: Date;
  decidedByUserId?: string;
}

// ── Shared helpers ───────────────────────────────────────────────────────────

const ENQUIRY_SOURCES: EnquirySource[] = ["WALK_IN", "PHONE", "WHATSAPP", "WEBSITE", "REFERRAL", "OTHER"];
const GENDERS: Gender[] = ["MALE", "FEMALE", "OTHER"];
const DECISION_STATUSES: DecisionStatus[] = [
  "UNDER_REVIEW", "INTERVIEW_SCHEDULED", "WAITLISTED", "ACCEPTED", "REJECTED", "WITHDRAWN",
];
const NAME_PATTERN = /^[\p{L}][\p{L}\p{M}'’\- ]*$/u;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Normalize a Kenyan mobile number to +2547/1XXXXXXXX; null when invalid. */
export function normalizeKenyanPhone(raw: string): string | null {
  const digits = raw.replace(/[\s\-()]/g, "");
  let m = /^\+?254([17]\d{8})$/.exec(digits);
  if (m) return `+254${m[1]}`;
  m = /^0([17]\d{8})$/.exec(digits);
  if (m) return `+254${m[1]}`;
  return null;
}

function cleanText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.trim().replace(/\s+/g, " ") || undefined;
}

function parseIsoDate(raw: string | undefined, field: string, errors: FieldError[]): Date | undefined {
  if (raw === undefined || raw === "") return undefined;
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

/**
 * Person-name check with a configurable cap: applicant names ≤ 80,
 * enquirer / guardian names ≤ 120.
 */
function validateName(
  raw: string | undefined,
  field: string,
  required: boolean,
  maxLen: number,
  errors: FieldError[],
): string | undefined {
  const value = cleanText(raw);
  if (!value) {
    if (required) errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (value.length > maxLen) {
    errors.push({ field, message: `Keep it under ${maxLen} characters` });
    return undefined;
  }
  if (!NAME_PATTERN.test(value)) {
    errors.push({ field, message: "Letters, spaces, hyphens and apostrophes only" });
    return undefined;
  }
  return value;
}

/** Required tenant-local entity id (trimmed, ≤ 40 chars). */
function requireId(raw: string | undefined, field: string, message: string, errors: FieldError[]): string | undefined {
  const value = raw?.trim();
  if (!value || value.length > 40) {
    errors.push({ field, message });
    return undefined;
  }
  return value;
}

function optionalId(raw: string | undefined, field: string, errors: FieldError[]): string | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  if (value.length > 40) {
    errors.push({ field, message: "Keep the id under 40 characters" });
    return undefined;
  }
  return value;
}

// ── Enquiry validation ───────────────────────────────────────────────────────

export function validateCreateEnquiryInput(
  raw: CreateEnquiryInput,
): ValidationResult<NormalizedEnquiryInput> {
  const errors: FieldError[] = [];

  const enquirerName = validateName(raw.enquirerName, "enquirerName", true, 120, errors);

  // Schema: AdmissionEnquiry.phoneNumber is a required column.
  let phoneNumber: string | undefined;
  if (raw.phoneNumber === undefined || raw.phoneNumber.trim() === "") {
    errors.push({ field: "phoneNumber", message: "A contact phone number is required" });
  } else {
    const normalized = normalizeKenyanPhone(raw.phoneNumber);
    if (!normalized) {
      errors.push({ field: "phoneNumber", message: "Enter a Kenyan mobile number, e.g. 0712 345 678" });
    } else {
      phoneNumber = normalized;
    }
  }

  let email: string | undefined;
  if (raw.email !== undefined && raw.email.trim() !== "") {
    const value = raw.email.trim();
    if (value.length > 120 || !EMAIL_PATTERN.test(value)) {
      errors.push({ field: "email", message: "Enter a valid email address" });
    } else {
      email = value;
    }
  }

  const learnerName = validateName(raw.learnerName, "learnerName", false, 120, errors);

  let educationLevelId: string | undefined;
  if (raw.educationLevelId !== undefined && raw.educationLevelId.trim() !== "") {
    const value = raw.educationLevelId.trim();
    if (value.length > 40) {
      errors.push({ field: "educationLevelId", message: "Keep the id under 40 characters" });
    } else {
      educationLevelId = value;
    }
  }

  // Schema default OTHER applies when the caller does not pick a source.
  let source: EnquirySource = "OTHER";
  if (raw.source !== undefined) {
    if (ENQUIRY_SOURCES.includes(raw.source as EnquirySource)) {
      source = raw.source as EnquirySource;
    } else {
      errors.push({ field: "source", message: `Source must be one of: ${ENQUIRY_SOURCES.join(", ")}` });
    }
  }

  let notes: string | undefined;
  if (raw.notes !== undefined && raw.notes.trim() !== "") {
    const value = raw.notes.trim();
    if (value.length > 500) {
      errors.push({ field: "notes", message: "Keep notes under 500 characters" });
    } else {
      notes = value;
    }
  }

  const nextFollowUpAt = parseIsoDate(raw.nextFollowUpAt, "nextFollowUpAt", errors);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      enquirerName: enquirerName!,
      phoneNumber: phoneNumber!,
      email,
      learnerName,
      educationLevelId,
      source,
      notes,
      nextFollowUpAt,
    },
  };
}

const PROGRESS_TARGETS: Array<Exclude<EnquiryStatus, "NEW">> = ["FOLLOW_UP", "CONVERTED", "CLOSED"];

export function validateProgressEnquiryInput(
  raw: ProgressEnquiryInput,
): ValidationResult<{ enquiryId: string; status: Exclude<EnquiryStatus, "NEW"> }> {
  const errors: FieldError[] = [];
  const enquiryId = requireId(raw.enquiryId, "enquiryId", "Enquiry id is required", errors);
  if (!PROGRESS_TARGETS.includes(raw.status)) {
    errors.push({ field: "status", message: "Target status must be FOLLOW_UP, CONVERTED or CLOSED" });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { enquiryId: enquiryId!, status: raw.status } };
}

// ── Application validation ───────────────────────────────────────────────────

export function validateCreateApplicationInput(
  raw: CreateApplicationInput,
): ValidationResult<NormalizedApplicationInput> {
  const errors: FieldError[] = [];

  const firstName = validateName(raw.firstName, "firstName", true, 80, errors);
  const middleName = validateName(raw.middleName, "middleName", false, 80, errors);
  const lastName = validateName(raw.lastName, "lastName", true, 80, errors);

  if (raw.dateOfBirth === undefined || raw.dateOfBirth === "") {
    errors.push({ field: "dateOfBirth", message: "Date of birth is required" });
  }
  const dateOfBirth = parseIsoDate(raw.dateOfBirth, "dateOfBirth", errors);
  if (dateOfBirth) {
    const ageYears = (Date.now() - dateOfBirth.getTime()) / (365.25 * 24 * 3600 * 1000);
    if (ageYears < 2 || ageYears > 21) {
      errors.push({ field: "dateOfBirth", message: "Applicant age should be between 2 and 21 years at application" });
    }
  }

  if (!GENDERS.includes(raw.gender as Gender)) {
    errors.push({ field: "gender", message: `Gender must be one of: ${GENDERS.join(", ")}` });
  }

  const educationLevelId = requireId(raw.educationLevelId, "educationLevelId", "Select the education level", errors);
  const academicYearId = requireId(raw.academicYearId, "academicYearId", "Select the academic year", errors);
  const targetClassGroupId = requireId(
    raw.targetClassGroupId,
    "targetClassGroupId",
    "Select the class the applicant would join",
    errors,
  );

  const guardianName = validateName(raw.guardianName, "guardianName", true, 120, errors);

  let guardianPhone: string | undefined;
  if (raw.guardianPhone === undefined || raw.guardianPhone.trim() === "") {
    errors.push({ field: "guardianPhone", message: "Guardian phone number is required" });
  } else {
    const normalized = normalizeKenyanPhone(raw.guardianPhone);
    if (!normalized) {
      errors.push({ field: "guardianPhone", message: "Enter a Kenyan mobile number, e.g. 0712 345 678" });
    } else {
      guardianPhone = normalized;
    }
  }

  const enquiryId = optionalId(raw.enquiryId, "enquiryId", errors);

  let previousSchool: string | undefined;
  if (raw.previousSchool !== undefined && raw.previousSchool.trim() !== "") {
    const value = raw.previousSchool.trim().replace(/\s+/g, " ");
    if (value.length > 120) {
      errors.push({ field: "previousSchool", message: "Keep it under 120 characters" });
    } else {
      previousSchool = value;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      firstName: firstName!,
      middleName,
      lastName: lastName!,
      dateOfBirth: dateOfBirth!,
      gender: raw.gender as Gender,
      educationLevelId: educationLevelId!,
      academicYearId: academicYearId!,
      targetClassGroupId: targetClassGroupId!,
      guardianName: guardianName!,
      guardianPhone: guardianPhone!,
      enquiryId,
      previousSchool,
    },
  };
}

// ── Decision validation ──────────────────────────────────────────────────────

export function validateDecideApplicationInput(
  raw: DecideApplicationInput,
): ValidationResult<NormalizedDecisionInput> {
  const errors: FieldError[] = [];

  if (!DECISION_STATUSES.includes(raw.decision as DecisionStatus)) {
    errors.push({ field: "decision", message: `Decision must be one of: ${DECISION_STATUSES.join(", ")}` });
  }

  let notes: string | undefined;
  if (raw.notes !== undefined && raw.notes.trim() !== "") {
    const value = raw.notes.trim();
    if (value.length > 300) {
      errors.push({ field: "notes", message: "Keep the decision notes under 300 characters" });
    } else {
      notes = value;
    }
  }

  const decidedAt = parseIsoDate(raw.decidedAt, "decidedAt", errors);

  const decidedByUserId = optionalId(raw.decidedByUserId, "decidedByUserId", errors);

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { decision: raw.decision as DecisionStatus, notes, decidedAt, decidedByUserId } };
}
