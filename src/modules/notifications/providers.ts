/**
 * SchoolManSys - SMS provider abstraction (audit Ch.5 §5.2). Two built-ins:
 *
 *   log     - writes to the server log; the development/pilot default, so the
 *             whole flow works before an SMS account is provisioned
 *   http    - POSTs {to, message, sender} to SMS_GATEWAY_URL (an
 *             Africa's Talking-style gateway contract), expecting 2xx
 *
 * Selected by SMS_PROVIDER (log|http), provider credentials by env; nothing
 * hard-codes a vendor. Tests inject their own provider object.
 */
import { ValidationError } from "../../lib/tenancy/errors.ts";

export interface SmsSendResult {
  ok: boolean;
  providerId?: string;
  error?: string;
}

export interface SmsProvider {
  readonly name: string;
  send(to: string, body: string): Promise<SmsSendResult>;
}

/** Development/pilot provider: logs instead of sending, always "succeeds". */
export class LogSmsProvider implements SmsProvider {
  readonly name = "log";
  async send(to: string, body: string): Promise<SmsSendResult> {
    console.log(`[sms:${this.name}] to=${to} body=${JSON.stringify(body)}`);
    return { ok: true, providerId: `log-${Date.now()}` };
  }
}

/** Generic HTTP gateway (Africa's Talking-style JSON contract). */
export class HttpSmsProvider implements SmsProvider {
  readonly name = "http";
  constructor(
    private readonly gatewayUrl: string,
    private readonly apiKey: string | undefined,
    private readonly senderId: string | undefined,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}
  async send(to: string, body: string): Promise<SmsSendResult> {
    try {
      const res = await this.fetchImpl(this.gatewayUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({ to, message: body, sender: this.senderId }),
      });
      if (!res.ok) {
        return { ok: false, error: `Gateway responded ${res.status}` };
      }
      const data = (await res.json().catch(() => null)) as { messageId?: string; SmsMessageId?: string } | null;
      return { ok: true, providerId: data?.messageId ?? data?.SmsMessageId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "Gateway unreachable" };
    }
  }
}

/** Pick the provider from env: SMS_PROVIDER=log|http (default log). */
export function getNotificationProvider(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): SmsProvider {
  const kind = (env.SMS_PROVIDER ?? "log").toLowerCase();
  if (kind === "http") {
    if (!env.SMS_GATEWAY_URL) {
      throw new ValidationError(
        [{ field: "SMS_GATEWAY_URL", message: "SMS_PROVIDER=http requires SMS_GATEWAY_URL" }],
        "SMS gateway configuration is incomplete - missing environment variables: SMS_GATEWAY_URL",
      );
    }
    return new HttpSmsProvider(env.SMS_GATEWAY_URL, env.SMS_GATEWAY_API_KEY, env.SMS_SENDER_ID, fetchImpl);
  }
  if (kind === "log") return new LogSmsProvider();
  throw new ValidationError([{ field: "SMS_PROVIDER", message: `Unknown SMS_PROVIDER "${kind}" (log|http)` }]);
}
