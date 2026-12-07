/**
 * SchoolManSys - Daraja (M-Pesa) client unit tests.
 *
 * Network is stubbed with injectable fetchImpl, so these run with no database
 * and no outbound access:
 *   npx tsx --test tests/unit/daraja.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DARAJA_SANDBOX_URL,
  DarajaError,
  darajaConfigFromEnv,
  darajaOAuth,
  darajaPassword,
  darajaStkPush,
  darajaStkQuery,
  darajaTimestamp,
  parseStkCallback,
} from "../../src/lib/mpesa/daraja.ts";
import { ValidationError } from "../../src/lib/tenancy/errors.ts";

const CONFIG = {
  baseUrl: DARAJA_SANDBOX_URL,
  consumerKey: "test-key",
  consumerSecret: "test-secret",
  shortcode: "174379",
  passkey: "test-passkey",
  callbackBaseUrl: "https://school.example.co.ke",
};

function jsonFetch(status: number, payload: unknown) {
  return (async () => new Response(JSON.stringify(payload), { status })) as typeof fetch;
}

function captureFetch(status: number, payload: unknown, captured: { url: string; init?: RequestInit }[]) {
  return (async (url: string, init?: RequestInit) => {
    captured.push({ url, init });
    return new Response(JSON.stringify(payload), { status });
  }) as typeof fetch;
}

/** Routes each URL to its own canned response (OAuth vs STK endpoints). */
function routeFetch(
  routes: Array<{ match: RegExp; status: number; payload: unknown }>,
  captured: { url: string; init?: RequestInit }[],
) {
  return (async (url: string, init?: RequestInit) => {
    captured.push({ url, init });
    const hit = routes.find((r) => r.match.test(url));
    if (!hit) throw new Error(`unexpected URL in test: ${url}`);
    return new Response(JSON.stringify(hit.payload), { status: hit.status });
  }) as typeof fetch;
}

// ── Timestamp / password ─────────────────────────────────────────────────────

test("darajaTimestamp formats as yyyymmddHHMMSS in UTC", () => {
  assert.equal(darajaTimestamp(new Date(Date.UTC(2026, 11, 7, 9, 1, 56))), "20261207090156");
  assert.equal(darajaTimestamp(new Date(Date.UTC(2026, 0, 3, 13, 5, 9))), "20260103130509");
});

test("darajaPassword is base64 of shortcode+passkey+timestamp", () => {
  const d = new Date(Date.UTC(2026, 11, 7, 9, 1, 56));
  const expected = Buffer.from("174379test-passkey20261207090156").toString("base64");
  assert.equal(darajaPassword(CONFIG, d), expected);
});

// ── Config from env ──────────────────────────────────────────────────────────

test("darajaConfigFromEnv lists every missing variable", () => {
  try {
    darajaConfigFromEnv({});
    assert.fail("expected ValidationError");
  } catch (err) {
    assert.ok(err instanceof ValidationError);
    const fields = (err as ValidationError).fieldErrors?.map((f) => f.field) ?? [];
    assert.ok(fields.includes("MPESA_CONSUMER_KEY"));
    assert.ok(fields.includes("MPESA_PASSKEY"));
  }
});

test("darajaConfigFromEnv defaults baseUrl to the sandbox and strips callback slashes", () => {
  const cfg = darajaConfigFromEnv({
    MPESA_CONSUMER_KEY: "k",
    MPESA_CONSUMER_SECRET: "s",
    MPESA_SHORTCODE: "174379",
    MPESA_PASSKEY: "p",
    MPESA_CALLBACK_BASE: "https://school.example.co.ke/",
  });
  assert.equal(cfg.baseUrl, DARAJA_SANDBOX_URL);
  assert.equal(cfg.callbackBaseUrl, "https://school.example.co.ke");
});

// ── OAuth ────────────────────────────────────────────────────────────────────

test("darajaOAuth sends Basic auth and returns the token", async () => {
  const captured: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = captureFetch(200, { access_token: "tok-1", expires_in: "3599" }, captured);
  const token = await darajaOAuth(CONFIG, fetchImpl);
  assert.equal(token, "tok-1");
  assert.match(captured[0].url, /oauth\/v1\/generate\?grant_type=client_credentials/);
  assert.match(String(captured[0].init?.headers?.Authorization), /^Basic /);
});

test("darajaOAuth maps provider failure to DarajaError with status", async () => {
  await assert.rejects(
    darajaOAuth(CONFIG, jsonFetch(400, { error: "invalid_client" })),
    (err: unknown) => err instanceof DarajaError && err.status === 400,
  );
});

// ── STK push ─────────────────────────────────────────────────────────────────

test("darajaStkPush posts the signed request and returns checkout ids", async () => {
  const captured: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = routeFetch(
    [
      { match: /oauth\/v1\/generate/, status: 200, payload: { access_token: "tok-push" } },
      {
        match: /stkpush\/v1\/processrequest/,
        status: 200,
        payload: {
          MerchantRequestID: "29115-34620561-1",
          CheckoutRequestID: "ws_CO_DMZ_12321_1234567890",
          ResponseCode: "0",
          ResponseDescription: "Success. Request accepted for processing",
          CustomerMessage: "Success. Request accepted for processing",
        },
      },
    ],
    captured,
  );
  const result = await darajaStkPush(
    CONFIG,
    { amount: 1, msisdn: "254708374149", accountReference: "SchoolManSys", transactionDesc: "Fee payment" },
    fetchImpl,
  );
  assert.equal(result.checkoutRequestId, "ws_CO_DMZ_12321_1234567890");
  // The client fetches an OAuth token first, then posts the signed push request.
  assert.match(captured[0].url, /oauth\/v1\/generate/);
  assert.match(String(captured[0].init?.headers?.Authorization), /^Basic /);
  assert.match(captured[1].url, /stkpush\/v1\/processrequest/);
  assert.match(String(captured[1].init?.headers?.Authorization), /^Bearer /);
  const body = JSON.parse(String(captured[1].init?.body));
  assert.equal(body.BusinessShortCode, "174379");
  assert.equal(body.PartyA, "254708374149");
  assert.equal(body.TransactionType, "CustomerPayBillOnline");
  assert.match(body.CallBackURL, /^https:\/\/school\.example\.co\.ke\/api\/billing\/mpesa\/callback$/);
  assert.match(body.Password, /^[A-Za-z0-9+/=]+$/);
});

test("darajaStkPush validates amount and msisdn", async () => {
  await assert.rejects(
    darajaStkPush(CONFIG, { amount: 0, msisdn: "254708374149", accountReference: "SMS", transactionDesc: "x" }, jsonFetch(200, {})),
    ValidationError,
  );
  await assert.rejects(
    darajaStkPush(CONFIG, { amount: 5, msisdn: "0712345678", accountReference: "SMS", transactionDesc: "x" }, jsonFetch(200, {})),
    ValidationError,
  );
});

test("darajaStkPush rejects a non-zero ResponseCode", async () => {
  const captured: { url: string; init?: RequestInit }[] = [];
  await assert.rejects(
    darajaStkPush(
      CONFIG,
      { amount: 5, msisdn: "254708374149", accountReference: "SMS", transactionDesc: "x" },
      routeFetch(
        [
          { match: /oauth\/v1\/generate/, status: 200, payload: { access_token: "tok-x" } },
          { match: /stkpush\/v1\/processrequest/, status: 200, payload: { ResponseCode: "1", ResponseDescription: "The initiator information is invalid." } },
        ],
        captured,
      ),
    ),
    (err: unknown) => err instanceof DarajaError && /rejected/.test(err.message),
  );
});

// ── STK query ────────────────────────────────────────────────────────────────

test("darajaStkQuery returns the provider ResultCode", async () => {
  const captured: { url: string; init?: RequestInit }[] = [];
  const fetchImpl = routeFetch(
    [
      { match: /oauth\/v1\/generate/, status: 200, payload: { access_token: "tok-q" } },
      {
        match: /stkpushquery\/v1\/query/,
        status: 200,
        payload: { ResponseCode: "0", ResponseDescription: "The service request is processed successfully.", ResultCode: "1032", ResultDesc: "Request cancelled by user" },
      },
    ],
    captured,
  );
  const result = await darajaStkQuery(CONFIG, "ws_CO_DMZ_12321_1234567890", fetchImpl);
  assert.equal(result.resultCode, "1032");
  assert.match(captured[0].url, /oauth\/v1\/generate/);
  assert.match(captured[1].url, /stkpushquery\/v1\/query/);
});

test("darajaStkQuery rejects malformed CheckoutRequestID", async () => {
  await assert.rejects(darajaStkQuery(CONFIG, "bogus", jsonFetch(200, {})), ValidationError);
});

// ── Callback parsing ─────────────────────────────────────────────────────────

const SUCCESS_CALLBACK = {
  Body: {
    stkCallback: {
      MerchantRequestID: "29115-34620561-1",
      CheckoutRequestID: "ws_CO_DMZ_12321_1234567890",
      ResultCode: 0,
      ResultDesc: "The service request is processed successfully.",
      CallbackMetadata: {
        Item: [
          { Name: "Amount", Value: 1 },
          { Name: "MpesaReceiptNumber", Value: "SBC1AA2XYZ" },
          { Name: "Balance" },
          { Name: "TransactionDate", Value: "20261207090156" },
          { Name: "PhoneNumber", Value: 254708374149 },
        ],
      },
    },
  },
};

test("parseStkCallback maps a successful payment to typed fields", () => {
  const parsed = parseStkCallback(SUCCESS_CALLBACK);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.resultCode, "0");
  assert.equal(parsed.amount, 1);
  assert.equal(parsed.receiptNumber, "SBC1AA2XYZ");
  assert.equal(parsed.phoneNumber, "254708374149");
  assert.ok(parsed.transactionDate instanceof Date);
});

test("parseStkCallback marks cancellations as not ok but keeps the ids", () => {
  const parsed = parseStkCallback({
    Body: { stkCallback: { CheckoutRequestID: "ws_CO_X", ResultCode: 1032, ResultDesc: "Request cancelled by user" } },
  });
  assert.equal(parsed.ok, false);
  assert.equal(parsed.resultCode, "1032");
  assert.equal(parsed.checkoutRequestId, "ws_CO_X");
  assert.equal(parsed.receiptNumber, undefined);
});

test("parseStkCallback throws ValidationError on malformed bodies", () => {
  assert.throws(() => parseStkCallback({}), ValidationError);
  assert.throws(() => parseStkCallback({ Body: { stkCallback: { ResultCode: 0 } } }), ValidationError);
});
