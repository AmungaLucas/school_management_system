/**
 * SchoolManSys - rate limiter tests (audit Ch.5 §5.6): fixed window counting,
 * retry-after, pruning and the 429 envelope error.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkRateLimit, enforceRateLimit, resetRateLimitsForTests, RateLimitError } from "../../src/lib/rate-limit.ts";

test("fixed window counts up to the limit then rejects with retry-after", () => {
  resetRateLimitsForTests();
  const opts = { limit: 3, windowMs: 60_000 };
  const t0 = 1_000_000;
  assert.equal(checkRateLimit("k1", opts, t0).allowed, true);
  assert.equal(checkRateLimit("k1", opts, t0 + 1000).allowed, true);
  assert.equal(checkRateLimit("k1", opts, t0 + 2000).allowed, true);
  const breach = checkRateLimit("k1", opts, t0 + 3000);
  assert.equal(breach.allowed, false);
  assert.ok(breach.retryAfterSeconds >= 1 && breach.retryAfterSeconds <= 60);
  // A new window resets the bucket.
  assert.equal(checkRateLimit("k1", opts, t0 + 60_001).allowed, true);
});

test("keys are independent (ip:bucket keyspacing)", () => {
  resetRateLimitsForTests();
  const opts = { limit: 1, windowMs: 60_000 };
  const t0 = 2_000_000;
  assert.equal(checkRateLimit("a", opts, t0).allowed, true);
  assert.equal(checkRateLimit("a", opts, t0).allowed, false);
  assert.equal(checkRateLimit("b", opts, t0).allowed, true);
});

test("enforceRateLimit throws the RATE_LIMITED envelope error (429)", () => {
  resetRateLimitsForTests();
  const request = new Request("https://app.test/api/auth/signin", { headers: { "x-forwarded-for": "41.90.1.2" } });
  enforceRateLimit(request, "signin", { limit: 2, windowMs: 60_000 });
  enforceRateLimit(request, "signin", { limit: 2, windowMs: 60_000 });
  let thrown: unknown;
  try {
    enforceRateLimit(request, "signin", { limit: 2, windowMs: 60_000 });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof RateLimitError);
  assert.equal((thrown as RateLimitError).code, "RATE_LIMITED");
  assert.equal((thrown as RateLimitError).httpStatus, 429);
  assert.match((thrown as RateLimitError).message, /Too many requests/);
});
