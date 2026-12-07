# Route-Handler Wiring — Next.js App Router reference

How Next.js App Router route files bind to the tenancy layer and the module
services. **Status update (2026-12-07): the §3 routes now exist in this
repository under `src/app/api/**` (learners, attendance register, payment
allocation, admissions conversion, invitations, platform tenants, auth,
health) and `next build` + `next start` are verified — §5 remains the
app-repo assembly checklist (DATABASE_URL, AUTH_SECRET, migrate + seed).** The glue lives in `src/adapters/with-tenant.ts` (framework-free) and
`src/adapters/prisma-adapter.ts` (the one Db implementation). Services never
see a request; route files never touch Prisma.

## 1. Session resolution (middleware sketch, Auth.js)

```ts
// src/auth.ts (app repository)
import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { prisma } from "@/lib/prisma";

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: [
    Credentials({
      // identity module verifies the scrypt hash from UserCredential
      // (passwordHash, passwordUpdatedAt, failedAttempts, lockedUntil);
      // bcryptjs is NOT used anywhere in this codebase.
      async authorize(credentials) {
        const user = await prisma.user.findUnique({ where: { email: String(credentials?.email ?? "") } });
        if (!user) return null;
        const credential = await prisma.userCredential.findUnique({ where: { userId: user.id } });
        if (!credential || !verifyScrypt(String(credentials?.password ?? ""), credential.passwordHash)) return null;
        return { id: user.id, email: user.email, name: user.fullName };
      },
    }),
  ],
  session: { strategy: "jwt" },
  callbacks: {
    jwt({ token, user }) { if (user) token.userId = user.id; return token; },
    session({ session, token }) { session.user.id = token.userId as string; return session; },
  },
});
```

The JWT must carry the **User.id** (the central identity), not a membership id —
memberships are resolved per tenant on every request by `resolveTenantContext`.

## 2. Tenant resolution — precedence and security

Selection order (first match wins), implemented in `tenantFromRequest(req)`:

1. **Subdomain** (production): `{slug}.schoolman.sys` from the `host` header →
   looked up via `TenantDomain`/`Tenant.slug` (`adapter.findTenantBySlug`).
2. **Verified custom domain** (production): full `host` match on
   `TenantDomain.domain`.
3. **`x-tenant` header** (trusted internal callers, integration tests).
4. **`?tenant=` query parameter** (local development only).

```ts
export function tenantFromRequest(req: HttpRequestLike): string {
  const url = new URL(req.url);
  const explicit = url.searchParams.get("tenant");
  const host = req.headers.get("host") ?? "";
  const sub = host.split(".")[0];
  // resolve slug/domain → tenant id via adapter; header fallback:
  return explicit ?? sub ?? req.headers.get("x-tenant") ?? "";
}
```

**Security note (non-negotiable):** never read a tenantId from a request body
or JSON payload. The body is attacker-controlled data; the tenancy boundary
must be derived from routing-level signals (host, configured header) and then
re-verified against the database by `resolveTenantContext` (tenant exists and
is ACTIVE, caller holds an ACTIVE membership). Every list query the services
run is scoped with `scopedTenantWhere(ctx)`, and every read/write-by-id passes
`assertSameTenant` — so a forged body value can never widen a query.

## 3. Route files

Shared bootstrap (one module, imported by every route):

```ts
// src/lib/api.ts (app repository)
import { auth } from "@/auth";
import { buildPrismaAdapter } from "@/adapters/prisma-adapter.ts";
import { withTenantHandler } from "@/adapters/with-tenant.ts";
import { prisma } from "@/lib/prisma";

export const prismaAdapter = buildPrismaAdapter(prisma);
export const withTenant = withTenantHandler; // re-export for brevity in routes
export const resolveSession = async (req) => { const s = await auth(); return s ? { userId: s.user.id } : null; };
```

### Learners — `app/api/learners/route.ts`

```ts
import { withTenantHandler } from "@/adapters/with-tenant.ts";
import { jsonResponse } from "@/adapters/with-tenant.ts";
import { registerLearner, listLearners } from "@/modules/learners/service.ts";
import { prismaAdapter, resolveSession } from "@/lib/api.ts";
import { tenantFromRequest } from "@/lib/tenant-from-request.ts";

export const POST = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => jsonResponse(await registerLearner(ctx, prismaAdapter, await req.json()), 201));

export const GET = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    const q = new URL(req.url).searchParams;
    return jsonResponse(await listLearners(ctx, prismaAdapter, {
      status: q.get("status") ?? undefined,
      classGroupId: q.get("classGroupId") ?? undefined,
      search: q.get("search") ?? undefined,
      page: Number(q.get("page") ?? 1),
      pageSize: Number(q.get("pageSize") ?? 20),
    }));
  });
```

### Attendance register — `app/api/attendance/sessions/[id]/register/route.ts`

```ts
import { withTenantHandler, jsonResponse } from "@/adapters/with-tenant.ts";
import { takeRegister } from "@/modules/attendance/service.ts";
import { prismaAdapter, resolveSession } from "@/lib/api.ts";
import { tenantFromRequest } from "@/lib/tenant-from-request.ts";

export const POST = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    const { id } = await req.params;           // Next 15: params is a Promise
    return jsonResponse(await takeRegister(ctx, prismaAdapter,
      { sessionId: id, ...await req.json() }));
  });
```

### Billing allocation — `app/api/finance/payments/[id]/allocate/route.ts`

```ts
import { withTenantHandler, jsonResponse } from "@/adapters/with-tenant.ts";
import { allocatePayment } from "@/modules/billing/service.ts";
import { prismaAdapter, resolveSession } from "@/lib/api.ts";
import { tenantFromRequest } from "@/lib/tenant-from-request.ts";

export const POST = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    const { id } = await req.params;
    // invariant violations (over-allocation, unconfirmed payment) → ConflictError → 409 envelope
    return jsonResponse(await allocatePayment(ctx, prismaAdapter, { paymentId: id, ...await req.json() }));
  });
```

### Admissions conversion — `app/api/admissions/applications/[id]/convert/route.ts`

```ts
import { withTenantHandler, jsonResponse } from "@/adapters/with-tenant.ts";
import { convertApplication } from "@/modules/admissions/service.ts";
import { prismaAdapter, resolveSession } from "@/lib/api.ts";
import { tenantFromRequest } from "@/lib/tenant-from-request.ts";

export const POST = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    const { id } = await req.params;
    // double permission admissions.applications.convert + learners.create
    return jsonResponse(await convertApplication(ctx, prismaAdapter, id), 201);
  });
```

### Identity invite — `app/api/identity/invitations/route.ts`

```ts
import { withTenantHandler, jsonResponse } from "@/adapters/with-tenant.ts";
import { randomBytes, scrypt } from "node:crypto";
import { prismaAdapter, resolveSession } from "@/lib/api.ts";
import { tenantFromRequest } from "@/lib/tenant-from-request.ts";
import { requirePermission } from "@/lib/tenancy/guard.ts";

export const POST = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    requirePermission(ctx, "identity.invitations.manage");
    const body = await req.json();
    const rawToken = randomBytes(32).toString("base64url");
    const tokenHash = scryptSyncHash(rawToken);            // hash only — never store the raw token
    const invitation = await prismaAdapter.createInvitation({
      tenantId: ctx.tenantId, schoolId: ctx.schoolId,
      type: body.type, email: body.email, tokenHash,
      roleId: body.roleId ?? null, invitedByUserId: ctx.userId,
      expiresAt: new Date(body.expiresAt),
    });
    return jsonResponse({ id: invitation.id, email: invitation.email, inviteUrl: `/invite/${rawToken}` }, 201);
  });
```

(The identity service module has since landed in `src/modules/identity/`
with `inviteUser(ctx, ...)`; prefer it over the raw adapter port — the
route below keeps the direct `createInvitation` call as the low-level
reference.)

### Platform provisioning — `app/api/platform/tenants/route.ts`

```ts
import { withTenantHandler, jsonResponse } from "@/adapters/with-tenant.ts";
import { prismaAdapter, resolveSession } from "@/lib/api.ts";
import { tenantFromRequest } from "@/lib/tenant-from-request.ts";
import { requireContext } from "@/lib/tenancy/guard.ts";

export const POST = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    const ctx0 = requireContext("platform.tenants.manage"); // also gate isPlatformAdmin at resolveSession
    const body = await req.json();
    // ATOMIC: tenant + domain + school + campus + owner membership + subscription
    const result = await prismaAdapter.provisionTenantData(body);
    return jsonResponse(result, 201);
  });

export const GET = withTenantHandler({ adapter: prismaAdapter, resolveSession, tenantFromRequest },
  async (ctx, req) => {
    const q = new URL(req.url).searchParams;
    return jsonResponse(await prismaAdapter.listTenants({
      search: q.get("search") ?? undefined,
      status: q.get("status") ?? undefined,
      skip: (Number(q.get("page") ?? 1) - 1) * Number(q.get("pageSize") ?? 20),
      take: Number(q.get("pageSize") ?? 20),
    }));
  });
```

Platform routes resolve the session on the **back-office host** (no tenant
subdomain); `resolveTenantContext` is replaced by a platform guard
(`user.isPlatformAdmin === true` + `platform.console.access`) in production.

## 4. Error-envelope serialization

`withTenantHandler` returns `{ status, body }` where `body` is the envelope
produced by `toErrorEnvelope`:

```json
{ "error": { "code": "CROSS_TENANT_BLOCKED", "message": "Requested resource belongs to a different school" } }
```

Next.js mapping (the only framework-specific line in the app):

```ts
const result = await POST(req);
return Response.json(result.body, { status: result.status });
```

Code → status: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` / `CROSS_TENANT_BLOCKED` /
`MEMBERSHIP_INACTIVE` / `TENANT_SUSPENDED` / `NO_MEMBERSHIP` 403 · `NOT_FOUND` 404 ·
`CONFLICT` 409 · `VALIDATION_FAILED` 422 (with `fieldErrors`) · `INTERNAL` 500.
Unknown (non-AppError) throws never leak internals — they serialize as 500
`INTERNAL`. CrossTenantAccessError carries code `CROSS_TENANT_BLOCKED` on the
403 `ForbiddenError` base; asserted by the parity checker.

## 5. Assembly checklist

1. **npm dependencies:** `prisma` + `@prisma/client` (generated client), `tsx`
   (seed + scripts), `vitest` (tests), `next`, `next-auth` (Auth.js), `esbuild`
   (build). **No bcryptjs** — password hashing uses Node's built-in `scrypt`
   (`UserCredential.passwordHash`, `failedAttempts`, `lockedUntil`).
2. **`package.json`:**
   ```json
   "prisma": { "seed": "tsx prisma/seed.ts" },
   "scripts": {
     "migrate": "prisma migrate dev",
     "db:seed": "prisma db seed",
     "test": "vitest run tests/unit tests/tenancy",
     "test:unit": "tsx tests/unit/tenancy-guard.test.ts"
   }
   ```
3. **Env vars** (`.env.example` + seed requirements):
   - `DATABASE_URL` — `mysql://user:password@localhost:3306/schoolmansys`
   - `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD` (required for seeding)
   - `SEED_DEMO=1`, `DEMO_TENANT_SLUG`, `DEMO_OWNER_EMAIL`, `DEMO_OWNER_PASSWORD` (demo optional)
   - `AUTH_SECRET` (Auth.js sessions — add to `.env.example` when wiring auth)
4. **DB bootstrap:** `npx prisma migrate dev && npx prisma db seed` — the seed
   is idempotent (RBAC catalog from `prisma/rbac-catalog.json`, platform admin,
   optional demo school) and safe to re-run after every migration.
5. **Tests:** `npx vitest run tests/unit` (14 pure suites: tenancy guard,
   with-tenant glue, 9 module services, integration scenario, 2 UI suites —
   also runnable via `bash assets/run-unit-tests.sh` / `npm test`), then
   `npx vitest run tests/tenancy` against a real MySQL for the
   schema-isolation suite. The unit mocks double
   as the adapter contract — keep them in sync when ports evolve.
6. **`.ts` import extensions:** module and adapter files import with explicit
   `.ts` extensions (they run under Node type-stripping, tsx and vitest). With
   plain `tsc`, set `"allowImportingTsExtensions": true` + `"noEmit": true`;
   under Next.js, Turbopack/webpack resolve the extensions natively.
7. **Adapter build once:** create `const prismaAdapter = buildPrismaAdapter(prisma)`
   in a singleton module (see `src/lib/api.ts` sketch) — never per request.
