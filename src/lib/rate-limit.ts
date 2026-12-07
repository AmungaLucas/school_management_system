/**
 * SchoolManSys - in-process rate limiting for authentication-adjacent
 * endpoints (audit Ch.5 §5.6, Table 3 P1): a fixed-window counter per
 * key (IP + bucket), backed by a pruned in-memory Map. Redis ships in
 * docker-compose; when REDIS_URL is set in a multi-instance deployment the
 * same interface should be backed by Redis - the call sites do not change.
 *
 * Every failure returns the standard §4 envelope shape (code RATE_LIMITED,
 * HTTP 429 with Retry-After).
 */
import { AppError } from "./tenancy/errors.ts";

export interface RateLimitOptions {
  /** Max requests per window for the key. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
}

export interface RateLimitVerdict {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export class RateLimitError extends AppError {
  constructor(retryAfterSeconds: number) {
    super("RATE_LIMITED", `Too many requests - retry after ${retryAfterSeconds}s`, 429);
    this.name = "RateLimitError";
  }
}

const buckets = new Map<string, { count: number; resetAt: number }>();
const MAX_BUCKETS = 10_000;

function prune(now: number): void {
  if (buckets.size < MAX_BUCKETS) return;
  for (const [k, v] of buckets) {
    if (v.resetAt <= now) buckets.delete(k);
    if (buckets.size <= MAX_BUCKETS / 2) break;
  }
}

/** Fixed-window limiter. Pure and deterministic; exported for unit tests. */
export function checkRateLimit(key: string, opts: RateLimitOptions, now: number = Date.now()): RateLimitVerdict {
  prune(now);
  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + opts.windowMs });
    return { allowed: true, remaining: opts.limit - 1, retryAfterSeconds: 0 };
  }
  existing.count++;
  if (existing.count > opts.limit) {
    return { allowed: false, remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
  }
  return { allowed: true, remaining: opts.limit - existing.count, retryAfterSeconds: 0 };
}

export function resetRateLimitsForTests(): void {
  buckets.clear();
}

/** Extract the caller IP from proxy headers the same way the API layer does. */
export function callerIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  return forwarded ? forwarded.split(",")[0]!.trim() : (request.headers.get("x-real-ip") ?? "unknown");
}

/** Run a limiter against a Request; throws RateLimitError on breach. */
export function enforceRateLimit(
  request: Request,
  bucket: string,
  opts: RateLimitOptions = { limit: 20, windowMs: 60_000 },
): void {
  const verdict = checkRateLimit(`${bucket}:${callerIp(request)}`, opts);
  if (!verdict.allowed) {
    throw new RateLimitError(verdict.retryAfterSeconds);
  }
}
