/**
 * SchoolManSys - learner biodata validators (Documents 01, 02 and 22 §11.4).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`. Kenya-
 * specific rules: names ≤ 80 chars, Kenyan mobile numbers normalized to
 * +2547XXXXXXXX / +2541XXXXXXXX, identifiers are typed per Document 01 §26
 * (no identifier is universally mandatory).
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export type Gender = "MALE" | "FEMALE" | "OTHER";
export type LearnerIdentifierType =
  | "BIRTH_CERTIFICATE"
  | "NEMIS_UPI"
  | "KNEC_ASSESSMENT_NUMBER"
  | "PASSPORT"
  | "ALUMNUS_NUMBER"
  | "OTHER";
export type GuardianRelationship = "MOTHER" | "FATHER" | "GUARDIAN" | "SPONSOR" | "OTHER";

export interface RegisterLearnerInput {
  admissionNumber?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  dateOfBirth?: string; // ISO date (YYYY-MM-DD)
  gender?: Gender;
  admissionDate?: string; // ISO date
  classGroupId: string;
  identifiers?: Array<{ type: LearnerIdentifierType; identifierValue: string; issuedBy?: string }>;
  guardians?: Array<{
    guardianId?: string; // link an existing guardian
    firstName?: string; // or create one inline
    lastName?: string;
    phoneNumber?: string;
    relationship?: GuardianRelationship;
    isPrimaryContact?: boolean;
    accessLevel?: "FULL" | "LIMITED" | "VIEW_ONLY";
  }>;
}

export interface NormalizedLearnerInput {
  admissionNumber?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  dateOfBirth?: Date;
  gender?: Gender;
  admissionDate?: Date;
  classGroupId: string;
  identifiers: Array<{ type: LearnerIdentifierType; identifierValue: string; issuedBy?: string }>;
  guardians: Array<{
    guardianId?: string;
    firstName?: string;
    lastName?: string;
    phoneNumber?: string;
    relationship: GuardianRelationship;
    isPrimaryContact: boolean;
    accessLevel: "FULL" | "LIMITED" | "VIEW_ONLY";
  }>;
}

const GENDERS: Gender[] = ["MALE", "FEMALE", "OTHER"];
const IDENTIFIER_TYPES: LearnerIdentifierType[] = [
  "BIRTH_CERTIFICATE", "NEMIS_UPI", "KNEC_ASSESSMENT_NUMBER", "PASSPORT", "ALUMNUS_NUMBER", "OTHER",
];
const RELATIONSHIPS: GuardianRelationship[] = ["MOTHER", "FATHER", "GUARDIAN", "SPONSOR", "OTHER"];
const NAME_PATTERN = /^[\p{L}][\p{L}\p{M}'’\- ]*$/u;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ID_VALUE_PATTERN = /^[\p{L}\p{N}/\-]{1,64}$/u;

function cleanName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.trim().replace(/\s+/g, " ") || undefined;
}

/** Normalize a Kenyan mobile number to +2547/1XXXXXXXX; null when invalid. */
export function normalizeKenyanPhone(raw: string): string | null {
  const digits = raw.replace(/[\s\-()]/g, "");
  let m = /^\+?254([17]\d{8})$/.exec(digits);
  if (m) return `+254${m[1]}`;
  m = /^0([17]\d{8})$/.exec(digits);
  if (m) return `+254${m[1]}`;
  return null;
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

function validateName(
  raw: string | undefined,
  field: string,
  required: boolean,
  errors: FieldError[],
): string | undefined {
  const value = cleanName(raw);
  if (!value) {
    if (required) errors.push({ field, message: "This field is required" });
    return undefined;
  }
  if (value.length > 80) {
    errors.push({ field, message: "Keep names under 80 characters" });
    return undefined;
  }
  if (!NAME_PATTERN.test(value)) {
    errors.push({ field, message: "Letters, spaces, hyphens and apostrophes only" });
    return undefined;
  }
  return value;
}

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

export function validateRegisterLearnerInput(
  raw: RegisterLearnerInput,
): ValidationResult<NormalizedLearnerInput> {
  const errors: FieldError[] = [];

  const firstName = validateName(raw.firstName, "firstName", true, errors);
  const lastName = validateName(raw.lastName, "lastName", true, errors);
  const middleName = validateName(raw.middleName, "middleName", false, errors);

  let admissionNumber: string | undefined;
  if (raw.admissionNumber !== undefined && raw.admissionNumber !== "") {
    const value = raw.admissionNumber.trim();
    if (value.length > 40) {
      errors.push({ field: "admissionNumber", message: "Keep it under 40 characters" });
    } else if (!/^[\w./\-]+$/.test(value)) {
      errors.push({ field: "admissionNumber", message: "Letters, numbers, dots, slashes and hyphens only" });
    } else {
      admissionNumber = value;
    }
  }

  const dateOfBirth = parseIsoDate(raw.dateOfBirth, "dateOfBirth", errors);
  if (dateOfBirth) {
    const ageMs = Date.now() - dateOfBirth.getTime();
    const ageYears = ageMs / (365.25 * 24 * 3600 * 1000);
    if (ageYears < 2 || ageYears > 21) {
      errors.push({ field: "dateOfBirth", message: "Learner age should be between 2 and 21 years" });
    }
  }

  const admissionDate = parseIsoDate(raw.admissionDate, "admissionDate", errors) ?? undefined;

  let gender: Gender | undefined;
  if (raw.gender !== undefined) {
    if (GENDERS.includes(raw.gender)) {
      gender = raw.gender;
    } else {
      errors.push({ field: "gender", message: `Gender must be one of: ${GENDERS.join(", ")}` });
    }
  }

  const classGroupId = raw.classGroupId?.trim();
  if (!classGroupId || classGroupId.length > 40) {
    errors.push({ field: "classGroupId", message: "Select the class the learner joins" });
  }

  const identifiers: NormalizedLearnerInput["identifiers"] = [];
  (raw.identifiers ?? []).forEach((ident, index) => {
    const path = `identifiers[${index}]`;
    const value = ident.identifierValue?.trim();
    if (!IDENTIFIER_TYPES.includes(ident.type)) {
      errors.push({ field: `${path}.type`, message: "Unknown identifier type" });
    } else if (!value || !ID_VALUE_PATTERN.test(value)) {
      errors.push({ field: `${path}.identifierValue`, message: "Enter the identifier value (letters, numbers, / and -)" });
    } else {
      identifiers.push({ type: ident.type, identifierValue: value, issuedBy: ident.issuedBy?.trim() || undefined });
    }
  });

  const guardians: NormalizedLearnerInput["guardians"] = [];
  (raw.guardians ?? []).forEach((g, index) => {
    const path = `guardians[${index}]`;
    if (g.guardianId) {
      guardians.push({
        guardianId: g.guardianId.trim(),
        relationship: RELATIONSHIPS.includes(g.relationship as GuardianRelationship)
          ? (g.relationship as GuardianRelationship) : "GUARDIAN",
        isPrimaryContact: g.isPrimaryContact ?? false,
        accessLevel: g.accessLevel ?? "FULL",
      });
      return;
    }
    const gFirst = validateName(g.firstName, `${path}.firstName`, true, errors);
    const gLast = validateName(g.lastName, `${path}.lastName`, true, errors);
    let phone: string | undefined;
    if (g.phoneNumber) {
      const normalized = normalizeKenyanPhone(g.phoneNumber);
      if (!normalized) {
        errors.push({ field: `${path}.phoneNumber`, message: "Enter a Kenyan mobile number, e.g. 0712 345 678" });
      } else {
        phone = normalized;
      }
    }
    if (gFirst && gLast) {
      guardians.push({
        firstName: gFirst,
        lastName: gLast,
        phoneNumber: phone,
        relationship: RELATIONSHIPS.includes(g.relationship as GuardianRelationship)
          ? (g.relationship as GuardianRelationship) : "GUARDIAN",
        isPrimaryContact: g.isPrimaryContact ?? false,
        accessLevel: g.accessLevel ?? "FULL",
      });
    }
  });

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      admissionNumber,
      firstName: firstName!,
      lastName: lastName!,
      middleName,
      dateOfBirth,
      gender,
      admissionDate,
      classGroupId: classGroupId!,
      identifiers,
      guardians,
    },
  };
}

export interface ArchiveLearnerInput {
  learnerId: string;
  status: "GRADUATED" | "TRANSFERRED_OUT" | "WITHDRAWN" | "ARCHIVED";
  reason?: string;
  exitDate?: string;
}

export function validateArchiveLearnerInput(
  raw: ArchiveLearnerInput,
): ValidationResult<Required<Pick<ArchiveLearnerInput, "learnerId" | "status">> & { reason?: string; exitDate?: Date }> {
  const errors: FieldError[] = [];
  const learnerId = raw.learnerId?.trim();
  if (!learnerId || learnerId.length > 40) {
    errors.push({ field: "learnerId", message: "Learner id is required" });
  }
  if (!["GRADUATED", "TRANSFERRED_OUT", "WITHDRAWN", "ARCHIVED"].includes(raw.status)) {
    errors.push({ field: "status", message: "Choose a valid exit status" });
  }
  const exitDate = parseIsoDate(raw.exitDate, "exitDate", errors);
  if (raw.reason !== undefined && raw.reason.length > 500) {
    errors.push({ field: "reason", message: "Keep the reason under 500 characters" });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { learnerId: learnerId!, status: raw.status, reason: raw.reason?.trim(), exitDate } };
}
