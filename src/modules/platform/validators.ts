/**
 * SchoolManSys - platform tenant validators (Documents 03 and 22 §11.1).
 *
 * Pure functions, no dependencies: each input yields either a normalized value
 * or per-field errors the API envelope forwards as `fieldErrors`.
 *
 * Conventions (documented decisions):
 *   - Slugs and domains are NOT case-normalized here: the provisioning wizard
 *     lowercases client-side and these validators enforce the lowercase
 *     patterns exactly, so what is validated is what is stored.
 *   - campusName/campusCode/plan have MVP defaults applied here
 *     ('Main Campus' / 'MAIN' / PILOT).
 *   - A suspension/archiving REASON is required by the service (setTenantStatus)
 *     because the rule depends on the TARGET status, which the shared tenant
 *     action validator does not know. The validator only enforces the 300
 *     character cap.
 */

import type { FieldError } from "../../lib/tenancy/errors.ts";

export type SubscriptionPlanCode = "PILOT" | "STARTER" | "GROWTH" | "PREMIUM";
export type TenantStatusCode = "PROVISIONING" | "ACTIVE" | "SUSPENDED" | "ARCHIVED";

export interface ProvisionTenantInput {
  tenantName: string;
  slug: string;
  domain: string;
  schoolName: string;
  county?: string;
  town?: string;
  campusName?: string;
  campusCode?: string;
  plan?: SubscriptionPlanCode;
}

export interface NormalizedProvisionInput {
  tenantName: string;
  slug: string;
  domain: string;
  schoolName: string;
  county?: string;
  town?: string;
  campusName: string;
  campusCode: string;
  plan: SubscriptionPlanCode;
}

export interface TenantActionInput {
  tenantId: string;
  reason?: string;
}

const PLANS: SubscriptionPlanCode[] = ["PILOT", "STARTER", "GROWTH", "PREMIUM"];
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{2,39}$/;
const DOMAIN_PATTERN = /^[a-z0-9.-]+\.[a-z]{2,}$/;
const CAMPUS_CODE_PATTERN = /^[A-Z0-9]{2,10}$/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: FieldError[] };

function cleanText(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  return raw.trim().replace(/\s+/g, " ") || undefined;
}

/** Provisioning wizard input: creates tenant + primary domain + school + main campus + subscription. */
export function validateProvisionTenantInput(
  raw: ProvisionTenantInput,
): ValidationResult<NormalizedProvisionInput> {
  const errors: FieldError[] = [];

  const tenantName = cleanText(raw.tenantName);
  if (!tenantName) {
    errors.push({ field: "tenantName", message: "This field is required" });
  } else if (tenantName.length > 120) {
    errors.push({ field: "tenantName", message: "Keep the tenant name under 120 characters" });
  }

  const slug = raw.slug?.trim();
  if (!slug) {
    errors.push({ field: "slug", message: "Choose a URL slug for the tenant (e.g. mara-edu)" });
  } else if (!SLUG_PATTERN.test(slug)) {
    errors.push({
      field: "slug",
      message: "Use 3-40 lowercase letters, numbers or hyphens, starting with a letter or digit",
    });
  }

  const domain = raw.domain?.trim();
  if (!domain) {
    errors.push({ field: "domain", message: "Enter the tenant's workspace domain (e.g. app.maraedu.ac.ke)" });
  } else if (domain.length > 253 || !DOMAIN_PATTERN.test(domain)) {
    errors.push({ field: "domain", message: "Enter a valid lowercase domain such as app.maraedu.ac.ke" });
  }

  const schoolName = cleanText(raw.schoolName);
  if (!schoolName) {
    errors.push({ field: "schoolName", message: "This field is required" });
  } else if (schoolName.length > 120) {
    errors.push({ field: "schoolName", message: "Keep the school name under 120 characters" });
  }

  const county = cleanText(raw.county);
  if (county && county.length > 80) {
    errors.push({ field: "county", message: "Keep the county under 80 characters" });
  }
  const town = cleanText(raw.town);
  if (town && town.length > 80) {
    errors.push({ field: "town", message: "Keep the town under 80 characters" });
  }

  const campusName = cleanText(raw.campusName) ?? "Main Campus";
  if (campusName.length > 80) {
    errors.push({ field: "campusName", message: "Keep the campus name under 80 characters" });
  }

  const campusCode = raw.campusCode?.trim() ?? "MAIN";
  if (!CAMPUS_CODE_PATTERN.test(campusCode)) {
    errors.push({ field: "campusCode", message: "Use 2-10 uppercase letters or digits (e.g. MAIN)" });
  }

  const plan = raw.plan ?? "PILOT";
  if (!PLANS.includes(plan)) {
    errors.push({ field: "plan", message: `Plan must be one of: ${PLANS.join(", ")}` });
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      tenantName: tenantName!,
      slug: slug!,
      domain: domain!,
      schoolName: schoolName!,
      county,
      town,
      campusName,
      campusCode,
      plan,
    },
  };
}

/** Tenant lifecycle actions (setTenantStatus): tenantId plus an optional reason. */
export function validateTenantActionInput(
  raw: TenantActionInput,
): ValidationResult<Required<Pick<TenantActionInput, "tenantId">> & { reason?: string }> {
  const errors: FieldError[] = [];

  const tenantId = raw.tenantId?.trim();
  if (!tenantId || tenantId.length > 40) {
    errors.push({ field: "tenantId", message: "Tenant id is required" });
  }

  const reason = cleanText(raw.reason);
  if (reason && reason.length > 300) {
    errors.push({ field: "reason", message: "Keep the reason under 300 characters" });
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: { tenantId: tenantId!, reason } };
}
