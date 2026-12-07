# Platform Module — API & Screen Contract

Tenant provisioning and lifecycle, executed by platform administrators from
the internal console. Source of truth for route handlers, screens and tests.
Permission codes come from `prisma/rbac-catalog.json` (module `platform`);
error codes from `src/lib/tenancy/errors.ts`.

> ┌────────────────────────────── PLATFORM EXCEPTION ──────────────────────────┐
> │ This module is the ONE legitimate exception to tenant scoping. It operates │
> │ ACROSS tenants BY DESIGN: it provisions new tenants, lists every tenant    │
> │ and changes any tenant's lifecycle status. Its services therefore do NOT   │
> │ build a TenantContext, never call `assertSameTenant`/`scopedTenantWhere`   │
> │ and take ids from the URL/validated payload. The guard instead is:         │
> │   1. `resolvePlatformContext` — the caller must be a User with             │
> │      `isPlatformAdmin = true` and status `ACTIVE`, else 403                │
> │      `PLATFORM_FORBIDDEN`;                                                 │
> │   2. `requirePlatformPermission(ctx, code)` — every operation requires     │
> │      `platform.console.access` AND the operation's own `platform.*` code,  │
> │      else 403 `PERMISSION_DENIED`;                                         │
> │   3. every state change writes a platform audit entry (AuditLog, with the  │
> │      target tenantId — platform-wide entries write `tenantId: null`).      │
> └────────────────────────────────────────────────────────────────────────────┘

MVP authorization model: one console role. `User.isPlatformAdmin` grants all
three codes together — `platform.console.access`,
`platform.tenants.view`, `platform.tenants.manage`. Finer-grained platform
roles are post-MVP.

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "slug", "message": "Use 3-40 lowercase letters, numbers or hyphens, starting with a letter or digit" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PLATFORM_FORBIDDEN` 403 (not a platform admin,
unknown user or inactive admin account) · `PERMISSION_DENIED` 403 (admin
without the operation's code) · `NOT_FOUND` 404 · `CONFLICT` 409 ·
`VALIDATION_FAILED` 422 · `INTERNAL` 500.

`TENANT_SUSPENDED` (403) is raised on the *tenant-side* apps by
`resolveTenantContext` when this module suspends a tenant — see the lifecycle
section below.

---

## 1. Provision tenant

`POST /api/platform/tenants` — permission `platform.tenants.manage`
(+ `platform.console.access`)

```json
{
  "tenantName": "Mara Education Group",
  "slug": "mara-edu",
  "domain": "app.maraedu.ac.ke",
  "schoolName": "Mara Primary School",
  "county": "Narok",
  "town": "Mara Town",
  "campusName": "Main Campus",
  "campusCode": "MAIN",
  "plan": "PILOT"
}
```

Rules:
- `tenantName`/`schoolName` required, ≤ 120 chars; `county`/`town` optional,
  ≤ 80 chars; `reason`-style caps per validator.
- `slug` matches `^[a-z0-9][a-z0-9-]{2,39}$` (3–40 chars, lowercase). Not
  case-normalized server-side — the wizard lowercases client-side.
- `domain` matches `^[a-z0-9.-]+\.[a-z]{2,}$` (≤ 253 chars).
- `campusName` defaults to `"Main Campus"` (≤ 80); `campusCode` defaults to
  `"MAIN"` and must match `^[A-Z0-9]{2,10}$`; `plan` defaults to `PILOT` and
  must be one of `PILOT | STARTER | GROWTH | PREMIUM`.
- Uniqueness pre-checks → `CONFLICT`: `Tenant.slug` (@unique) and
  `TenantDomain.domain` (@unique). Schema constraints remain the final
  backstop inside the transaction.
- One write, one transaction: the Prisma adapter implements
  `db.provisionTenantData(payload)` wrapping all five inserts plus tenant
  activation in `prisma.$transaction` — Tenant (status `PROVISIONING`) +
  TenantDomain (`isPrimary: true`, `verifiedAt: null`) + School (timezone
  `Africa/Nairobi`) + Campus (`isMain: true`) + Subscription, then the tenant
  flips to `ACTIVE` with `provisionedAt` set. Either the whole tenant exists
  or nothing does. The in-memory test mock mirrors this sequentially.
- Subscription: `status: "TRIALING"` when `plan === "PILOT"`, otherwise
  `"ACTIVE"`; `currentPeriodStart = now`, `currentPeriodEnd = null` (billing
  cycle engine is post-MVP).

`201` response:

```json
{
  "tenant":    { "id": "tnt_84cuid", "name": "Mara Education Group", "slug": "mara-edu", "status": "ACTIVE", "provisionedAt": "2026-12-07T09:00:00.000Z", "createdAt": "2026-12-07T09:00:00.000Z", "updatedAt": "2026-12-07T09:00:00.000Z" },
  "domain":    { "id": "dmt_84cuid", "tenantId": "tnt_84cuid", "domain": "app.maraedu.ac.ke", "isPrimary": true, "verifiedAt": null, "createdAt": "2026-12-07T09:00:00.000Z" },
  "school":    { "id": "sch_84cuid", "tenantId": "tnt_84cuid", "name": "Mara Primary School", "county": "Narok", "town": "Mara Town", "timezone": "Africa/Nairobi" },
  "campus":    { "id": "cmp_84cuid", "tenantId": "tnt_84cuid", "schoolId": "sch_84cuid", "name": "Main Campus", "code": "MAIN", "isMain": true },
  "subscription": { "id": "sub_84cuid", "tenantId": "tnt_84cuid", "plan": "PILOT", "status": "TRIALING", "currentPeriodStart": "2026-12-07T09:00:00.000Z", "currentPeriodEnd": null }
}
```

(Row ids are cuids; abbreviated here.)

## 2. List tenants

`GET /api/platform/tenants?status=ACTIVE&search=mara&page=1&pageSize=20` —
permission `platform.tenants.view`

Response: `{ "rows": [ Tenant… ], "total": 3, "page": 1, "pageSize": 20 }`.
`status` optional filter (`PROVISIONING|ACTIVE|SUSPENDED|ARCHIVED`), `search`
matches tenant name/slug. `pageSize` capped at 100.

## 3. Tenant detail

`GET /api/platform/tenants/:id` — permission `platform.tenants.view`

Response: the overview object — `{ tenant, domains[], schools[], subscription,
membershipCount, learnerCount }`. Unknown id → `NOT_FOUND`. This feeds the
console tenant detail screen.

## 4. Set tenant status (lifecycle)

`POST /api/platform/tenants/:id/status` — permission `platform.tenants.manage`
(+ `platform.console.access`)

Suspension example (reason REQUIRED when suspending or archiving → else 422):

```json
{ "status": "SUSPENDED", "reason": "Invoice INV-2026-014 unpaid for 60 days" }
```

Reactivation example (reason optional):

```json
{ "status": "ACTIVE" }
```

Rules:
- `status` ∈ `ACTIVE | SUSPENDED | ARCHIVED` (anything else, including
  `PROVISIONING`, → `VALIDATION_FAILED`).
- Allowed transitions: `ACTIVE → SUSPENDED`, `SUSPENDED → ACTIVE`,
  `ACTIVE | SUSPENDED → ARCHIVED`. Every other pair → `CONFLICT`.
- `ARCHIVED` is terminal: any further status change → `CONFLICT`.
- `200` response: `{ "id", "name", "slug", "previousStatus", "status" }`.

---

## Tenant lifecycle

```
PROVISIONING ──(provisionTenantData transaction commits)──▶ ACTIVE
ACTIVE      ──(platform.tenant_suspended)──▶  SUSPENDED
SUSPENDED   ──(platform.tenant_reactivated)──▶ ACTIVE
ACTIVE  ─┐
         ├──(platform.tenant_archived)──▶ ARCHIVED  (terminal)
SUSPENDED┘
```

- `PROVISIONING` exists only inside the provisioning transaction; the commit
  flips the tenant to `ACTIVE` before any request can observe it. The
  status-change endpoint therefore never accepts `PROVISIONING` as a target
  and rejects transitions out of it.
- Suspending/archiving is what blocks tenant-side access:
  `resolveTenantContext` (src/lib/tenancy/tenant-context.ts) already rejects
  `SUSPENDED` tenants with `TENANT_SUSPENDED` (403) and `ARCHIVED` tenants
  with `NOT_FOUND` (404). This module only flips the flag — the tenancy layer
  enforces the rejection, no tenant-side code change is needed.

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `platform.tenant_provisioned` | POST /api/platform/tenants | after: tenantName, slug, domain, schoolName, campusName, campusCode, plan, subscriptionStatus |
| `platform.tenant_suspended` | POST /api/platform/tenants/:id/status (→ SUSPENDED) | before: status/name/slug; after: status + reason |
| `platform.tenant_reactivated` | POST /api/platform/tenants/:id/status (→ ACTIVE) | before: status/name/slug; after: status + reason (nullable) |
| `platform.tenant_archived` | POST /api/platform/tenants/:id/status (→ ARCHIVED) | before: status/name/slug; after: status + reason |

`AuditLog.tenantId` is nullable: platform-wide entries (e.g. a future console
login audit) write `null`; the four actions above carry the target tenant id.
Audit rows never contain secrets — names, slugs, domains, plans and statuses
only.

## Screen contract (platform console)

| Screen | Uses | Key elements |
| --- | --- | --- |
| Tenant list | listTenants | status filter chips (PROVISIONING/ACTIVE/SUSPENDED/ARCHIVED), search box, page controls, per-row status badge; render actions only when the context's permission set allows |
| Provisioning wizard | provisionTenant | steps: tenant identity (tenantName, slug with live availability check) → workspace domain → school & main campus (county/town, campusName/campusCode with defaults) → plan (PILOT/STARTER/GROWTH/PREMIUM) → review & create; shows the 409 slug/domain errors inline |
| Tenant detail | tenantOverview, setTenantStatus | overview header (status badge, plan, counts), domains + schools + subscription cards, lifecycle action buttons: Suspend (reason modal, mandatory), Reactivate, Archive (reason modal, terminal-warning); archived tenants render read-only |

## Route-handler wiring (Next.js App Router reference)

Platform routes resolve the **platform** context — NOT `resolveTenantContext`:

```ts
// app/api/platform/tenants/route.ts (in the app repository)
// const prismaAdapter: PlatformDb = buildPrismaAdapter(prisma);
export async function POST(req: Request) {
  const session = await auth();
  if (!session) return Unauthorized();
  const ctx = await resolvePlatformContext(prismaAdapter, {
    userId: session.user.id,
    ip: req.headers.get("x-forwarded-for") ?? undefined,
    ua: req.headers.get("user-agent") ?? undefined,
  });
  const body = await req.json();
  return runInPlatformContext(ctx, async () => {
    try {
      const created = await provisionTenant(ctx, prismaAdapter, body);
      return Response.json(created, { status: 201 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `PlatformDb` interface (extends `PlatformReader` from context.ts — one
method per query) is implemented by a thin Prisma adapter; the service layer
stays pure and the in-memory mock in `tests/unit/platform.test.ts` doubles as
the adapter contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.

> Out-of-scope needs (reported, not built): domain verification flow
> (TenantDomain.verifiedAt stays null until a DNS verification job exists),
> subscription billing cycles (currentPeriodEnd), per-tenant contact fields
> (Tenant.contactName/Phone/Email) on the provisioning form, and platform
> admin management UI (seeding isPlatformAdmin admins is an identity-module
> concern).
