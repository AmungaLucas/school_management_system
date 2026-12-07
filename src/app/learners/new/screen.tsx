/**
 * Register learner — CONTRACT.md §1 (walkthrough 1). Client-side validation
 * mirrors the server validators field-by-field; the server re-validates
 * regardless, so the disabled submit is a UX affordance, not a boundary.
 */
import { Button, Field, Page, Perm, Section } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export interface ClassOption { id: string; name: string }

export interface RegisterDraft {
  admissionNumber?: string;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  dateOfBirth?: string;
  gender?: string;
  classGroupId?: string;
  identifiers?: Array<{ type?: string; identifierValue?: string }>;
  guardians?: Array<{ firstName?: string; lastName?: string; phoneNumber?: string; relationship?: string; isPrimaryContact?: boolean; accessLevel?: string }>;
}

export const GENDERS = ["MALE", "FEMALE", "OTHER"];
export const IDENTIFIER_TYPES = ["BIRTH_CERTIFICATE", "NEMIS_UPI", "KNEC_ASSESSMENT_NUMBER", "PASSPORT", "ALUMNUS_NUMBER", "OTHER"];
export const GUARDIAN_RELATIONSHIPS = ["MOTHER", "FATHER", "GUARDIAN", "SPONSOR", "OTHER"];
export const GUARDIAN_ACCESS_LEVELS = ["FULL", "LIMITED", "VIEW_ONLY"];

const NAME_RE = /^[\p{L}][\p{L} '’-]{0,79}$/u;
const ADM_RE = /^[\w./-]{1,40}$/;

/** 0712 345 678 / +254712345678 → +254712345678; "" when not a Kenyan mobile. */
export function normalizeKenyanPhone(raw: string | undefined | null): string {
  const digits = (raw ?? "").replace(/[\s-]/g, "");
  if (/^\+254(7|1)\d{8}$/.test(digits)) return digits;
  if (/^0(7|1)\d{8}$/.test(digits)) return `+254${digits.slice(1)}`;
  return "";
}

function ageInYears(dob: string, today = new Date()): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const born = new Date(`${dob}T00:00:00Z`);
  if (Number.isNaN(born.getTime())) return null;
  let age = today.getUTCFullYear() - born.getUTCFullYear();
  const beforeBirthday =
    today.getUTCMonth() < born.getUTCMonth() ||
    (today.getUTCMonth() === born.getUTCMonth() && today.getUTCDate() < born.getUTCDate());
  if (beforeBirthday) age -= 1;
  return age;
}

/** Field → message map; submit stays disabled while any entry exists. */
export function validateRegisterDraft(draft: RegisterDraft): Record<string, string> {
  const errors: Record<string, string> = {};
  if (!draft.firstName || !NAME_RE.test(draft.firstName)) errors.firstName = "First name is required (letters, spaces, ' -; up to 80)";
  if (draft.middleName && !NAME_RE.test(draft.middleName)) errors.middleName = "Letters, spaces, ' - only";
  if (!draft.lastName || !NAME_RE.test(draft.lastName)) errors.lastName = "Last name is required (letters, spaces, ' -; up to 80)";
  if (draft.admissionNumber && !ADM_RE.test(draft.admissionNumber)) errors.admissionNumber = "Up to 40 chars; letters, digits, . / - only";
  const age = draft.dateOfBirth ? ageInYears(draft.dateOfBirth) : null;
  if (age === null) errors.dateOfBirth = "Date of birth is required (ISO date)";
  else if (age < 2 || age > 21) errors.dateOfBirth = "Learner age must be between 2 and 21 years";
  if (!draft.gender || !GENDERS.includes(draft.gender)) errors.gender = "Choose a gender";
  if (!draft.classGroupId) errors.classGroupId = "Choose the joining class";

  const guardians = draft.guardians ?? [];
  if (guardians.length === 0) errors.guardians = "At least one guardian is required";
  guardians.forEach((g, i) => {
    if (!g.firstName || !NAME_RE.test(g.firstName)) errors[`guardians.${i}.firstName`] = "Guardian first name is required";
    if (!g.lastName || !NAME_RE.test(g.lastName)) errors[`guardians.${i}.lastName`] = "Guardian last name is required";
    if (!normalizeKenyanPhone(g.phoneNumber)) errors[`guardians.${i}.phoneNumber`] = "Kenyan mobile required, e.g. 0712 345 678";
    if (!g.relationship || !GUARDIAN_RELATIONSHIPS.includes(g.relationship)) errors[`guardians.${i}.relationship`] = "Choose a relationship";
  });

  (draft.identifiers ?? []).forEach((id, i) => {
    if (!id.type || !IDENTIFIER_TYPES.includes(id.type)) errors[`identifiers.${i}.type`] = "Choose an identifier type";
    if (!id.identifierValue || id.identifierValue.length > 60) errors[`identifiers.${i}.identifierValue`] = "Identifier value is required (up to 60 chars)";
  });
  return errors;
}

export function RegisterLearnerScreen({ classes, draft = {}, perms }: {
  classes: ClassOption[]; draft?: RegisterDraft; perms: Perms;
}) {
  const errors = validateRegisterDraft(draft);
  const identifiers = draft.identifiers?.length ? draft.identifiers : [{}];
  const guardians = draft.guardians?.length ? draft.guardians : [{ isPrimaryContact: true, accessLevel: "FULL" }];
  return (
    <Perm perms={perms} perm="learners.create">
      <Page
        title="Register a learner"
        subtitle="Walkthrough 1 — biodata, identifiers and guardians. Admission number is generated as ADM/&lt;year&gt;/&lt;seq&gt; when omitted."
      >
        <Section title="Learner biodata">
          <form className="form-grid" method="post" action="/api/learners">
            <Field label="Admission number" hint="Optional — leave blank to auto-generate" error={errors.admissionNumber ?? null}>
              <input name="admissionNumber" defaultValue={draft.admissionNumber ?? ""} placeholder="ADM/2026/0001" />
            </Field>
            <Field label="First name" required error={errors.firstName ?? null}>
              <input name="firstName" defaultValue={draft.firstName ?? ""} />
            </Field>
            <Field label="Middle name" error={errors.middleName ?? null}>
              <input name="middleName" defaultValue={draft.middleName ?? ""} />
            </Field>
            <Field label="Last name" required error={errors.lastName ?? null}>
              <input name="lastName" defaultValue={draft.lastName ?? ""} />
            </Field>
            <Field label="Date of birth" required error={errors.dateOfBirth ?? null} hint="Age 2–21 at admission">
              <input type="date" name="dateOfBirth" defaultValue={draft.dateOfBirth ?? ""} />
            </Field>
            <Field label="Gender" required error={errors.gender ?? null}>
              <select name="gender" defaultValue={draft.gender ?? ""}>
                <option value="">Choose…</option>
                {GENDERS.map((g) => <option key={g} value={g}>{g}</option>)}
              </select>
            </Field>
            <Field label="Joining class" required error={errors.classGroupId ?? null} hint="Context-tenant classes only">
              <select name="classGroupId" defaultValue={draft.classGroupId ?? ""}>
                <option value="">Choose…</option>
                {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
          </form>
        </Section>

        <Section title="Identifiers" description="Repeatable — none is universally mandatory (Doc 01 §26).">
          {identifiers.map((id, i) => (
            <fieldset className="repeat" key={i}>
              <legend>Identifier {i + 1}</legend>
              <div className="form-grid">
                <Field label="Type" required error={errors[`identifiers.${i}.type`] ?? null}>
                  <select name={`identifiers.${i}.type`} defaultValue={id.type ?? ""}>
                    <option value="">Choose…</option>
                    {IDENTIFIER_TYPES.map((t) => <option key={t} value={t}>{t.replace(/_/g, " ")}</option>)}
                  </select>
                </Field>
                <Field label="Value" required error={errors[`identifiers.${i}.identifierValue`] ?? null}>
                  <input name={`identifiers.${i}.identifierValue`} defaultValue={id.identifierValue ?? ""} placeholder="KC/2024/556677" />
                </Field>
              </div>
            </fieldset>
          ))}
          <p className="caption">“Add another identifier” renders one more fieldset per tap.</p>
        </Section>

        <Section title="Guardians" description="Link an existing guardian or create inline; phone is normalized to +2547XXXXXXXX.">
          {guardians.map((g, i) => (
            <fieldset className="repeat" key={i}>
              <legend>Guardian {i + 1}</legend>
              <div className="form-grid">
                <Field label="First name" required error={errors[`guardians.${i}.firstName`] ?? null}>
                  <input name={`guardians.${i}.firstName`} defaultValue={g.firstName ?? ""} />
                </Field>
                <Field label="Last name" required error={errors[`guardians.${i}.lastName`] ?? null}>
                  <input name={`guardians.${i}.lastName`} defaultValue={g.lastName ?? ""} />
                </Field>
                <Field label="Phone" required error={errors[`guardians.${i}.phoneNumber`] ?? null} hint="07xx xxx xxx or +2547…">
                  <input name={`guardians.${i}.phoneNumber`} defaultValue={g.phoneNumber ?? ""} placeholder="0712 345 678" />
                </Field>
                <Field label="Relationship" required error={errors[`guardians.${i}.relationship`] ?? null}>
                  <select name={`guardians.${i}.relationship`} defaultValue={g.relationship ?? ""}>
                    <option value="">Choose…</option>
                    {GUARDIAN_RELATIONSHIPS.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                </Field>
                <Field label="Access level">
                  <select name={`guardians.${i}.accessLevel`} defaultValue={g.accessLevel ?? "FULL"}>
                    {GUARDIAN_ACCESS_LEVELS.map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                </Field>
                <Field label="Primary contact">
                  <input type="checkbox" name={`guardians.${i}.isPrimaryContact`} defaultChecked={g.isPrimaryContact ?? false} />
                </Field>
              </div>
            </fieldset>
          ))}
          {errors.guardians ? <p className="conflict">{errors.guardians}</p> : null}
        </Section>

        <Section title="Submit">
          <button className="btn btn-primary" type="submit" disabled={Object.keys(errors).length > 0}>
            Register learner
          </button>
          <p className="caption">
            POST /api/learners · permission <code>learners.create</code> · the server re-validates every field and answers 422 with per-field errors.
          </p>
        </Section>
      </Page>
    </Perm>
  );
}
