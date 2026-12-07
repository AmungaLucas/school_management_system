/**
 * SchoolManSys - notification template catalogue and rendering (pure).
 * Templates are plain strings with {{placeholder}} slots; rendering throws
 * on missing params and unknown templates so messages never go out half-filled.
 */
import { ValidationError } from "../../lib/tenancy/errors.ts";
import { normalizeKenyanPhone } from "../learners/validators.ts";

export const NOTIFICATION_TEMPLATES = {
  fee_reminder:
    "Dear Parent, fee balance for {{learnerName}} is KES {{balance}} for {{termName}}. Kindly pay {{dueHint}}. Thank you.",
  absence_alert:
    "Dear Parent, {{learnerName}} was marked ABSENT today ({{date}}). Please contact the school if this is unexpected - {{schoolName}}.",
  payment_received:
    "Dear Parent, we have received KES {{amount}} from {{payerName}} (receipt {{receiptNumber}}). Balance for {{learnerName}} is now KES {{balance}} - {{schoolName}}.",
  term_notice:
    "Dear Parent, {{termName}} opens on {{startDate}}. Fee statements are available at the school office - {{schoolName}}.",
} as const;

export type NotificationTemplate = keyof typeof NOTIFICATION_TEMPLATES;

const PLACEHOLDER = /\{\{\s*([a-zA-Z_]+)\s*\}\}/g;

export function templatePlaceholders(template: string): string[] {
  return [...template.matchAll(PLACEHOLDER)].map((m) => m[1]!);
}

export interface RenderedNotification {
  template: string;
  recipientPhone: string;
  body: string;
}

/** Validate phone + template, render placeholders, fail on anything missing. */
export function renderNotificationTemplate(
  template: string,
  params: Record<string, string | number>,
  recipientPhone: string,
): RenderedNotification {
  const bodyTemplate = (NOTIFICATION_TEMPLATES as Record<string, string>)[template];
  if (!bodyTemplate) {
    throw new ValidationError([
      { field: "template", message: `Unknown template "${template}". Available: ${Object.keys(NOTIFICATION_TEMPLATES).join(", ")}` },
    ]);
  }
  const normalized = normalizeKenyanPhone(recipientPhone);
  if (!normalized) {
    throw new ValidationError([{ field: "recipientPhone", message: "Recipient phone must be a Kenyan MSISDN (07.. / 2547..)" }]);
  }
  // Canonical wire form 2547XXXXXXXX (gateways accept both; keep one form).
  const phone = normalized.replace(/^\+/, "");
  const body = bodyTemplate.replace(PLACEHOLDER, (match, name: string) => {
    const value = params[name];
    if (value === undefined || value === null || value === "") {
      throw new ValidationError([{ field: "params", message: `Template "${template}" requires parameter "${name}"` }]);
    }
    return String(value);
  });
  if (body.includes("{{")) {
    throw new ValidationError([{ field: "params", message: `Template "${template}" still has unrendered placeholders` }]);
  }
  return { template, recipientPhone: phone, body };
}
