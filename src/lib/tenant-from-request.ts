/**
 * SchoolManSys - tenant selection from request signals (framework-free).
 *
 * Precedence (route-handlers.md §2, first match wins):
 *   1. subdomain            {slug}.schoolman.sys from the host header
 *   2. verified custom domain  - production-only, needs an async
 *     TenantDomain lookup, so it lives in the app repo; hosts that resolve
 *     this way arrive here with the tenant already pinned via a rewritten
 *     x-tenant header set by the trusted edge/proxy.
 *   3. x-tenant header      trusted internal callers and integration tests
 *   4. ?tenant= query       local development only (opt-in)
 *
 * SECURITY (non-negotiable): the tenant boundary is derived from
 * routing-level signals only - never from a request body. The selected
 * value is re-verified against the database by resolveTenantContext
 * (tenant must exist and be ACTIVE, caller must hold an ACTIVE
 * membership), so a forged signal cannot widen access beyond "same as
 * the host you are on".
 */

/** Minimal request shape: headers.get(name) + full url string. */
export interface RequestWithUrl {
  headers: { get(name: string): string | null };
  url: string;
}

export interface TenantFromRequestOptions {
  /** Trust the x-tenant header (default true - internal callers/tests). */
  allowHeader?: boolean;
  /** Trust the ?tenant= query parameter (default false - dev only). */
  allowQuery?: boolean;
}

/** Host labels that are never tenant slugs. */
const RESERVED_LABELS = new Set(["www", "app", "api", "admin", "localhost", "127", "0"]);

/**
 * Extract the tenant slug from the host header: the first DNS label of a
 * host with at least three labels (sub.schoolman.sys), skipping reserved
 * labels. Bare hosts (schoolman.sys, localhost:3000) return "".
 */
function subdomainSlug(host: string): string {
  const hostname = host.split(",")[0]!.trim().split(":")[0]!.toLowerCase();
  const labels = hostname.split(".");
  if (labels.length < 3) return "";
  const first = labels[0]!;
  return RESERVED_LABELS.has(first) ? "" : first;
}

/**
 * Resolve the tenant slug for a request. Returns "" when no signal is
 * present or enabled - resolveTenantContext turns an unknown slug into a
 * 404 NOT_FOUND envelope, never a silent fallback to another tenant.
 */
export function tenantFromRequest(
  req: RequestWithUrl,
  opts: TenantFromRequestOptions = {},
): string {
  const { allowHeader = true, allowQuery = false } = opts;

  const host = req.headers.get("host") ?? "";
  const sub = subdomainSlug(host);
  if (sub) return sub;

  if (allowHeader) {
    const header = req.headers.get("x-tenant");
    if (header) return header.trim();
  }

  if (allowQuery) {
    try {
      const q = new URL(req.url).searchParams.get("tenant");
      if (q) return q.trim();
    } catch {
      // malformed url - fall through to ""
    }
  }

  return "";
}
