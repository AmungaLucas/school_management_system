/**
 * SchoolManSys - Safaricom Daraja client (M-Pesa STK push, query, callback parse).
 *
 * The billing service owns payment state (PENDING → CONFIRMED + receipt code);
 * this client is the HTTP driver that talks to Daraja so the live sandbox cycle
 * can run against the same payment rows. Credentials come from the environment
 * (see .env.example) and are never hard-coded. `fetchImpl` is injectable so the
 * unit tests exercise the request/response handling without network access.
 *
 * Live-verified against the Daraja sandbox on 2026-12-07 (OAuth, STK push, STK
 * query). The callback leg needs a publicly reachable HTTPS URL for
 * MPESA_CALLBACK_BASE - until the app is deployed, receipts are confirmed via
 * STK query polling or manual receipt entry.
 */
import { ValidationError } from "../tenancy/errors.ts";

export const DARAJA_SANDBOX_URL = "https://sandbox.safaricom.co.ke";
export const MPESA_CALLBACK_PATH = "/api/billing/mpesa/callback";

/** Runtime configuration for the Daraja driver. */
export interface DarajaConfig {
  baseUrl: string;
  consumerKey: string;
  consumerSecret: string;
  /** Paybill/BuyGoods shortcode the school collects under. */
  shortcode: string;
  /** Daraja passkey for the shortcode (BusinessPasskey). */
  passkey: string;
  /** Public HTTPS origin the Safaricom callback will be POSTed to. */
  callbackBaseUrl: string;
}

/** Read and validate the Daraja settings from an environment map. */
export function darajaConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DarajaConfig {
  const required: Array<[string, string | undefined]> = [
    ["MPESA_CONSUMER_KEY", env.MPESA_CONSUMER_KEY],
    ["MPESA_CONSUMER_SECRET", env.MPESA_CONSUMER_SECRET],
    ["MPESA_SHORTCODE", env.MPESA_SHORTCODE],
    ["MPESA_PASSKEY", env.MPESA_PASSKEY],
    ["MPESA_CALLBACK_BASE", env.MPESA_CALLBACK_BASE],
  ];
  const missing = required.filter(([, v]) => !v).map(([k]) => k);
  if (missing.length > 0) {
    throw new ValidationError(
      missing.map((k) => ({ field: k, message: `${k} is required by the Daraja driver` })),
      `Daraja configuration is incomplete - missing environment variables: ${missing.join(", ")}`,
    );
  }
  return {
    baseUrl: env.MPESA_BASE_URL ?? DARAJA_SANDBOX_URL,
    consumerKey: env.MPESA_CONSUMER_KEY!,
    consumerSecret: env.MPESA_CONSUMER_SECRET!,
    shortcode: env.MPESA_SHORTCODE!,
    passkey: env.MPESA_PASSKEY!,
    callbackBaseUrl: env.MPESA_CALLBACK_BASE!.replace(/\/+$/, ""),
  };
}

/** yyyymmddHHMMSS timestamp Daraja signs the request with. */
export function darajaTimestamp(d: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    String(d.getUTCFullYear()) +
    p(d.getUTCMonth() + 1) +
    p(d.getUTCDate()) +
    p(d.getUTCHours()) +
    p(d.getUTCMinutes()) +
    p(d.getUTCSeconds())
  );
}

/** base64(shortcode + passkey + timestamp) as required by STK endpoints. */
export function darajaPassword(cfg: DarajaConfig, d: Date): string {
  return Buffer.from(`${cfg.shortcode}${cfg.passkey}${darajaTimestamp(d)}`).toString("base64");
}

export interface StkPushInput {
  /** Whole KES, 1 to 1_000_000 (sandbox and production minimum is 1). */
  amount: number;
  /** Payer MSISDN in international form: 2547XXXXXXXX / 2541XXXXXXXX. */
  msisdn: string;
  /** Shown on the customer's STK prompt, max 12 chars. */
  accountReference: string;
  transactionDesc: string;
  /** Callback path appended to MPESA_CALLBACK_BASE. */
  callbackPath?: string;
}

/** Raw Daraja payload field names are PascalCase (mapped to our camelCase). */
interface DarajaStkPushResponse {
  MerchantRequestID?: string;
  CheckoutRequestID?: string;
  ResponseCode?: string;
  ResponseDescription?: string;
  CustomerMessage?: string;
}

interface DarajaStkQueryResponse {
  ResponseCode?: string;
  ResponseDescription?: string;
  MerchantRequestID?: string;
  CheckoutRequestID?: string;
  ResultCode?: string | number;
  ResultDesc?: string;
}

interface DarajaOAuthResponse {
  access_token?: string;
  expires_in?: string;
}

interface DarajaCallbackItem {
  Name?: string;
  Value?: unknown;
}

export interface StkPushResult {
  responseCode: string;
  responseDescription: string;
  merchantRequestId: string;
  checkoutRequestId: string;
  customerMessage: string;
}

export interface StkQueryResult {
  responseCode: string;
  resultDesc: string;
  merchantRequestId?: string;
  checkoutRequestId?: string;
  /** "0" paid, "1032" cancelled by user, "1037" unreachable, other = provider code. */
  resultCode?: string;
}

/** Error carrying the provider status and payload so routes can map to §4 envelopes. */
export class DarajaError extends Error {
  constructor(
    public readonly status: number,
    public readonly payload: unknown,
    message: string,
  ) {
    super(message);
    this.name = "DarajaError";
  }
}

function assertConfigured(cfg: DarajaConfig): void {
  if (!cfg.consumerKey || !cfg.consumerSecret) {
    throw new ValidationError(
      [{ field: "MPESA_CONSUMER_KEY", message: "Daraja consumer key and secret are both required" }],
      "Daraja credentials are missing (MPESA_CONSUMER_KEY / MPESA_CONSUMER_SECRET)",
    );
  }
}

async function jsonOrThrow(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, init);
  } catch (cause) {
    throw new DarajaError(0, null, `Daraja request failed: ${(cause as Error).message}`);
  }
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    throw new DarajaError(res.status, body, `Daraja responded ${res.status}`);
  }
  return body;
}

/** OAuth2 access token (valid ~3600s; callers may cache briefly per process). */
export async function darajaOAuth(cfg: DarajaConfig, fetchImpl: typeof fetch = fetch): Promise<string> {
  assertConfigured(cfg);
  const body = (await jsonOrThrow(
    fetchImpl,
    `${cfg.baseUrl}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${Buffer.from(`${cfg.consumerKey}:${cfg.consumerSecret}`).toString("base64")}` } },
  )) as DarajaOAuthResponse;
  if (!body?.access_token) {
    throw new DarajaError(0, body, "Daraja OAuth response had no access_token");
  }
  return body.access_token;
}

/** Fire an STK push (Lipa na M-Pesa Online) and return the checkout ids. */
export async function darajaStkPush(
  cfg: DarajaConfig,
  input: StkPushInput,
  fetchImpl: typeof fetch = fetch,
): Promise<StkPushResult> {
  assertConfigured(cfg);
  if (!Number.isInteger(input.amount) || input.amount < 1 || input.amount > 1_000_000) {
    throw new ValidationError([{ field: "amount", message: "STK push amount must be a whole number between 1 and 1000000" }]);
  }
  if (!/^254\d{9}$/.test(input.msisdn)) {
    throw new ValidationError([{ field: "msisdn", message: "Payer MSISDN must be in international form 2547XXXXXXXX" }]);
  }
  if (!input.accountReference || input.accountReference.length > 12) {
    throw new ValidationError([{ field: "accountReference", message: "AccountReference is required and must be at most 12 characters" }]);
  }
  const token = await darajaOAuth(cfg, fetchImpl);
  const now = new Date();
  const body = (await jsonOrThrow(
    fetchImpl,
    `${cfg.baseUrl}/mpesa/stkpush/v1/processrequest`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        BusinessShortCode: cfg.shortcode,
        Password: darajaPassword(cfg, now),
        Timestamp: darajaTimestamp(now),
        TransactionType: "CustomerPayBillOnline",
        Amount: input.amount,
        PartyA: input.msisdn,
        PartyB: cfg.shortcode,
        PhoneNumber: input.msisdn,
        CallBackURL: `${cfg.callbackBaseUrl}${input.callbackPath ?? MPESA_CALLBACK_PATH}`,
        AccountReference: input.accountReference,
        TransactionDesc: input.transactionDesc,
      }),
    },
  )) as DarajaStkPushResponse;
  if (body.ResponseCode !== "0") {
    throw new DarajaError(0, body, `STK push rejected: ${body.ResponseDescription ?? "no description"}`);
  }
  return {
    responseCode: body.ResponseCode!,
    responseDescription: body.ResponseDescription!,
    merchantRequestId: body.MerchantRequestID!,
    checkoutRequestId: body.CheckoutRequestID!,
    customerMessage: body.CustomerMessage!,
  };
}

/** Ask Daraja for the outcome of a previous STK push (no callback needed). */
export async function darajaStkQuery(
  cfg: DarajaConfig,
  checkoutRequestId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<StkQueryResult> {
  assertConfigured(cfg);
  if (!/^ws_CO_\w{8,}$/.test(checkoutRequestId)) {
    throw new ValidationError([{ field: "checkoutRequestId", message: "CheckoutRequestID must look like ws_CO_XXXXXXXX" }]);
  }
  const token = await darajaOAuth(cfg, fetchImpl);
  const now = new Date();
  const body = (await jsonOrThrow(
    fetchImpl,
    `${cfg.baseUrl}/mpesa/stkpushquery/v1/query`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        BusinessShortCode: cfg.shortcode,
        Password: darajaPassword(cfg, now),
        Timestamp: darajaTimestamp(now),
        CheckoutRequestID: checkoutRequestId,
      }),
    },
  )) as DarajaStkQueryResponse;
  return {
    responseCode: body.ResponseCode ?? "",
    resultDesc: body.ResultDesc ?? body.ResponseDescription ?? "",
    merchantRequestId: body.MerchantRequestID,
    checkoutRequestId: body.CheckoutRequestID,
    resultCode: body.ResultCode !== undefined ? String(body.ResultCode) : undefined,
  };
}

const METADATA_FIELD = {
  amount: "Amount",
  receiptNumber: "MpesaReceiptNumber",
  balance: "Balance",
  transactionDate: "TransactionDate",
  phoneNumber: "PhoneNumber",
} as const;

/** Typed view of the STK callback Safaricom POSTs to MPESA_CALLBACK_PATH. */
export interface StkCallbackResult {
  merchantRequestId: string;
  checkoutRequestId: string;
  resultCode: string;
  resultDesc: string;
  /** True only when ResultCode is 0; CONFIRM payments only on this. */
  ok: boolean;
  amount?: number;
  receiptNumber?: string;
  balance?: string;
  transactionDate?: Date;
  phoneNumber?: string;
}

/** Parse and validate the raw callback body (pure - unit tested). */
export function parseStkCallback(raw: unknown): StkCallbackResult {
  const root = raw as {
    Body?: { stkCallback?: Record<string, unknown> & { CallbackMetadata?: { Item?: DarajaCallbackItem[] } } };
  };
  const cb = root?.Body?.stkCallback;
  if (!cb || typeof cb.CheckoutRequestID !== "string" || typeof cb.ResultCode === "undefined") {
    throw new ValidationError(
      [{ field: "Body.stkCallback", message: "CheckoutRequestID and ResultCode are required" }],
      "Malformed M-Pesa callback: Body.stkCallback with CheckoutRequestID and ResultCode is required",
    );
  }
  const items = Array.isArray(cb.CallbackMetadata?.Item) ? cb.CallbackMetadata.Item : [];
  const pick = (name: string): unknown => items.find((i) => i.Name === name)?.Value;

  const resultCode = String(cb.ResultCode);
  const dateRaw = pick(METADATA_FIELD.transactionDate);
  const parsed: StkCallbackResult = {
    merchantRequestId: typeof cb.MerchantRequestID === "string" ? cb.MerchantRequestID : "",
    checkoutRequestId: cb.CheckoutRequestID,
    resultCode,
    resultDesc: typeof cb.ResultDesc === "string" ? cb.ResultDesc : "",
    ok: resultCode === "0",
  };
  if (pick(METADATA_FIELD.amount) !== undefined) parsed.amount = Number(pick(METADATA_FIELD.amount));
  if (pick(METADATA_FIELD.receiptNumber) !== undefined) parsed.receiptNumber = String(pick(METADATA_FIELD.receiptNumber));
  if (pick(METADATA_FIELD.balance) !== undefined) parsed.balance = String(pick(METADATA_FIELD.balance));
  if (pick(METADATA_FIELD.phoneNumber) !== undefined) parsed.phoneNumber = String(pick(METADATA_FIELD.phoneNumber));
  if (typeof dateRaw === "string" && /^\d{14}$/.test(dateRaw)) {
    // yyyyMMddHHmmss in Nairobi time; treat as UTC wall clock for ordering only.
    parsed.transactionDate = new Date(
      Number(dateRaw.slice(0, 4)), Number(dateRaw.slice(4, 6)) - 1, Number(dateRaw.slice(6, 8)),
      Number(dateRaw.slice(8, 10)), Number(dateRaw.slice(10, 12)), Number(dateRaw.slice(12, 14)),
    );
  }
  return parsed;
}
