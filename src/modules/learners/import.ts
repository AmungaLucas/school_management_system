/**
 * SchoolManSys - CSV learner bulk import (audit Ch.5 §5.4): the term-start
 * onboarding path. Columns (header row required):
 *   admissionNumber,firstName,middleName,lastName,gender,dateOfBirth,
 *   guardianFirstName,guardianLastName,guardianPhone,guardianRelationship
 * Only firstName and lastName are required; admissionNumber is generated when
 * omitted; gender accepts F/M/FEMALE/MALE/OTHER; guardian columns are optional
 * but must come as a set.
 *
 * Every row goes through the ordinary registerLearner path - the same
 * validation, admission-number generation, enrolment and audit behaviour as
 * the single-learner form. Two modes:
 *   dryRun=true  - validate every row, write nothing, return the full error
 *                  list (the preview the import screen shows first);
 *   dryRun=false - commit row by row; a bad row is skipped and reported,
 *                  good rows are kept (partial import is the point).
 */
import { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import { ValidationError } from "../../lib/tenancy/errors.ts";
import { requirePermission } from "../../lib/tenancy/guard.ts";
import { LearnersDb, registerLearner } from "./service.ts";
import { validateRegisterLearnerInput, normalizeKenyanPhone, type GuardianRelationship } from "./validators.ts";

export interface LearnerImportDb extends LearnersDb {
  /** Guardians are reused by phone so a sibling import does not duplicate them. */
  findGuardianByPhone(tenantId: string, phoneNumber: string): Promise<{ id: string; firstName: string; lastName: string; phoneNumber: string } | null>;
}

export interface CsvParseError {
  line: number;
  field?: string;
  message: string;
}

export interface ParsedLearnerRow {
  line: number;
  admissionNumber?: string;
  firstName: string;
  middleName?: string;
  lastName: string;
  gender?: string;
  dateOfBirth?: string;
  guardianFirstName?: string;
  guardianLastName?: string;
  guardianPhone?: string;
  guardianRelationship?: string;
}

export interface ImportLearnersInput {
  csv: string;
  /** Every learner enrols into this class group (required by the service). */
  classGroupId: string;
  dryRun?: boolean;
}

export interface ImportLearnersResult {
  totalRows: number;
  created: number;
  guardiansLinked: number;
  skipped: number;
  dryRun: boolean;
  errors: Array<CsvParseError & { admissionNumber?: string }>;
}

const GENDER_ALIASES: Record<string, "MALE" | "FEMALE" | "OTHER"> = {
  f: "FEMALE", female: "FEMALE", m: "MALE", male: "MALE", other: "OTHER",
};

const GUARDIAN_RELATIONSHIPS = ["MOTHER", "FATHER", "GUARDIAN", "SPONSOR", "OTHER"];

/** Minimal RFC-4180-ish CSV reader (quotes, escaped quotes, CRLF). */
export function parseLearnersCsv(csv: string): { rows: ParsedLearnerRow[]; errors: CsvParseError[] } {
  const errors: CsvParseError[] = [];
  const text = csv.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n").filter((l, i) => l.trim() !== "" || i === 0);
  if (lines.length === 0) {
    return { rows: [], errors: [{ line: 1, message: "CSV is empty" }] };
  }
  const header = splitCsvLine(lines[0]!).map((h) => h.trim().toLowerCase().replace(/\s+/g, ""));
  for (const col of ["firstname", "lastname"]) {
    if (!header.includes(col)) {
      errors.push({ line: 1, field: col, message: `Missing required column "${col}"` });
    }
  }
  if (errors.length > 0) return { rows: [], errors };

  const rows: ParsedLearnerRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitCsvLine(lines[i]!);
    const get = (name: string): string => {
      const idx = header.indexOf(name);
      return idx >= 0 ? (cells[idx] ?? "").trim() : "";
    };
    const lineNo = i + 1;
    const firstName = get("firstname");
    const lastName = get("lastname");
    if (!firstName && !lastName && cells.every((c) => c.trim() === "")) continue; // blank line
    const guardianPhoneRaw = get("guardianphone");
    let guardianPhone: string | undefined;
    if (guardianPhoneRaw) {
      const normalized = normalizeKenyanPhone(guardianPhoneRaw);
      if (!normalized) {
        errors.push({ line: lineNo, field: "guardianPhone", message: `Guardian phone "${guardianPhoneRaw}" is not a Kenyan MSISDN` });
        guardianPhone = undefined;
      } else {
        guardianPhone = normalized.replace(/^\+/, "");
      }
    }
    const genderRaw = get("gender").toLowerCase();
    const gender = genderRaw ? GENDER_ALIASES[genderRaw] : undefined;
    if (genderRaw && !gender) {
      errors.push({ line: lineNo, field: "gender", message: `Gender "${get("gender")}" must be F/M/FEMALE/MALE/OTHER` });
    }
    rows.push({
      line: lineNo,
      admissionNumber: get("admissionnumber") || undefined,
      firstName,
      middleName: get("middlename") || undefined,
      lastName,
      gender,
      dateOfBirth: get("dateofbirth") || undefined,
      guardianFirstName: get("guardianfirstname") || undefined,
      guardianLastName: get("guardianlastname") || undefined,
      guardianPhone,
      guardianRelationship: (get("guardianrelationship").toUpperCase() || "GUARDIAN"),
    });
  }
  return { rows, errors };
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i++;
        } else inQuotes = false;
      } else cur += ch;
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur);
  return out;
}

/**
 * Staff action (permission learners.create). Row-by-row commit through
 * registerLearner; dry-run validates and writes nothing.
 */
export async function importLearners(
  ctx: TenantContext,
  db: LearnerImportDb,
  input: ImportLearnersInput,
): Promise<ImportLearnersResult> {
  requirePermission(ctx, "learners.create");
  if (!input.classGroupId) {
    throw new ValidationError([{ field: "classGroupId", message: "Select the class group the CSV learners enrol into" }]);
  }
  const { rows, errors } = parseLearnersCsv(input.csv);
  if (rows.length === 0) {
    throw new ValidationError([
      { field: "csv", message: errors[0]?.message ?? "CSV contained no data rows" },
    ]);
  }

  const result: ImportLearnersResult = {
    totalRows: rows.length,
    created: 0,
    guardiansLinked: 0,
    skipped: 0,
    dryRun: input.dryRun === true,
    errors: [...errors],
  };

  for (const row of rows) {
    const validation = validateRegisterLearnerInput({
      admissionNumber: row.admissionNumber,
      firstName: row.firstName,
      middleName: row.middleName,
      lastName: row.lastName,
      gender: row.gender as "MALE" | "FEMALE" | "OTHER" | undefined,
      dateOfBirth: row.dateOfBirth,
      classGroupId: input.classGroupId,
    });
    const guardianSet = [row.guardianFirstName ?? "", row.guardianLastName ?? "", row.guardianPhone ?? ""];
    const guardianProvided = guardianSet.some((v) => v !== "");
    let checked: ReturnType<typeof validateRegisterLearnerInput> = validation;
    if (validation.ok && guardianProvided && guardianSet.some((v) => v === "")) {
      checked = {
        ok: false,
        errors: [{ field: "guardian", message: "Guardian columns must be provided as a set (first name, last name, phone)" }],
      };
    }
    if (!checked.ok) {
      result.skipped++;
      for (const e of checked.errors) {
        result.errors.push({ line: row.line, field: e.field, message: e.message, admissionNumber: row.admissionNumber });
      }
      continue;
    }
    if (result.dryRun) {
      result.created++;
      continue;
    }
    try {
      // Guardians are reused by phone so siblings share one guardian record.
      let guardians: Array<{
        guardianId?: string; firstName?: string; lastName?: string; phoneNumber?: string;
        relationship?: GuardianRelationship; isPrimaryContact?: boolean; accessLevel?: "FULL" | "LIMITED" | "VIEW_ONLY";
      }> = [];
      if (guardianProvided) {
        const relationship = GUARDIAN_RELATIONSHIPS.includes(row.guardianRelationship ?? "")
          ? row.guardianRelationship!
          : "GUARDIAN";
        const existing = await db.findGuardianByPhone(ctx.tenantId, row.guardianPhone!);
        guardians = [{
          guardianId: existing?.id,
          firstName: existing ? undefined : row.guardianFirstName,
          lastName: existing ? undefined : row.guardianLastName,
          phoneNumber: row.guardianPhone,
          relationship: relationship as GuardianRelationship,
          isPrimaryContact: true,
          accessLevel: "FULL",
        }];
      }
      const learner = await registerLearner(ctx, db, {
        admissionNumber: row.admissionNumber,
        firstName: row.firstName,
        middleName: row.middleName,
        lastName: row.lastName,
        gender: row.gender as "MALE" | "FEMALE" | "OTHER" | undefined,
        dateOfBirth: row.dateOfBirth,
        classGroupId: input.classGroupId,
        guardians,
      });
      result.created++;
      result.guardiansLinked += guardians.length;
      void learner;
    } catch (err) {
      result.skipped++;
      result.errors.push({
        line: row.line,
        message: err instanceof Error ? err.message : "Row failed",
        admissionNumber: row.admissionNumber,
      });
    }
  }
  return result;
}
