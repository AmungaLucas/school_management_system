# Learners Module — API & Screen Contract

MVP vertical slice 1 (plan day 8). Source of truth for route handlers, screens
and tests. Permission codes come from `prisma/rbac-catalog.json`; error codes
from `src/lib/tenancy/errors.ts`. Every route below is wrapped in the tenant
context middleware described at the bottom — services never accept a
client-supplied `tenantId`.

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "firstName", "message": "This field is required" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`MEMBERSHIP_INACTIVE` 403 · `TENANT_SUSPENDED` 403 · `NO_MEMBERSHIP` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

---

## 1. Register learner

`POST /api/learners` — permission `learners.create`

Request body:

```json
{
  "admissionNumber": "ADM/2026/0001",
  "firstName": "Amina", "middleName": "Wanjiku", "lastName": "Otieno",
  "dateOfBirth": "2016-03-14", "gender": "FEMALE",
  "admissionDate": "2026-01-12",
  "classGroupId": "clr84...",
  "identifiers": [ { "type": "BIRTH_CERTIFICATE", "identifierValue": "KC/2024/556677" } ],
  "guardians": [ { "firstName": "Grace", "lastName": "Otieno",
                   "phoneNumber": "0712 345 678", "relationship": "MOTHER",
                   "isPrimaryContact": true, "accessLevel": "FULL" } ]
}
```

Rules:
- `admissionNumber` optional — when omitted the service generates
  `ADM/<year>/<seq>`; per-tenant uniqueness enforced by schema `@@unique([tenantId, admissionNumber])`.
- `classGroupId` must exist **in the context tenant** → else `NOT_FOUND`.
- Guardian phone normalized to `+2547XXXXXXXX`; guardian either references
  `guardianId` or is created inline.
- Duplicate admission number → `CONFLICT`.

`201` response: the learner snapshot (id, admissionNumber, names, status, dates).

## 2. List learners

`GET /api/learners?status=ACTIVE&classGroupId=…&search=amina&page=1&pageSize=20`
— permission `learners.view`

Query is always intersected with `tenantId` from the context. `pageSize` capped
at 100. Response: `{ rows, total, page, pageSize }`.

## 3. Learner detail

`GET /api/learners/:id` — permission `learners.view`

Fetch, then `assertSameTenant` (anti-IDOR backstop). Response: learner snapshot.
A resource from another tenant returns `403 CROSS_TENANT_BLOCKED` — never a
silent 404, so the audit trail can distinguish probing from noise.

## 4. Archive / exit learner

`POST /api/learners/:id/archive` — permission `learners.archive`

```json
{ "status": "TRANSFERRED_OUT", "reason": "Family relocated to Kisumu", "exitDate": "2026-06-30" }
```

`status` ∈ `GRADUATED | TRANSFERRED_OUT | WITHDRAWN | ARCHIVED`. Withdraws the
active enrolment (`COMPLETED` when graduated, `TRANSFERRED_OUT` otherwise) and
writes `learner.status_changed` with before/after payloads. Archiving twice →
`CONFLICT`.

---

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `learner.registered` | POST /api/learners | after: learner snapshot + classGroupId |
| `learner.status_changed` | archive | before: prior snapshot + reason/exitDate, after: new status |

Audit rows never contain plaintext secrets; before/after hold biodata fields only.

## Screen contract (walkthrough 1 — Register a learner)

| Screen element | Source field | Validation |
| --- | --- | --- |
| Admission number (optional) | `admissionNumber` | ≤ 40 chars, `[\w./-]` |
| First / middle / last name | `firstName` `middleName` `lastName` | letters, spaces, `'` `-`; ≤ 80 |
| Date of birth | `dateOfBirth` | ISO date; age 2–21 |
| Gender | `gender` | MALE / FEMALE / OTHER |
| Joining class | `classGroupId` | select of context-tenant classes |
| Identifiers (repeatable) | `identifiers[]` | typed enum + value pattern |
| Guardians (repeatable) | `guardians[]` | names + Kenyan phone; link-or-create |
| Submit enabled when | all required fields valid client-side | server re-validates regardless |

Screens render only actions the context's permission set allows; `learners.archive`
holders additionally see the Exit action on the detail page.

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/learners/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & LearnersDb = buildPrismaAdapter(prisma);
export async function POST(req: Request) {
  const session = await auth();
  if (!session) return Unauthorized();
  const ctx = await resolveTenantContext(prismaAdapter, {
    userId: session.user.id, tenantId: tenantFromRequest(req),
    ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
  });
  const body = await req.json();
  return runInTenantContext(ctx, async () => {
    try {
      const learner = await registerLearner(ctx, prismaAdapter, body);
      return Response.json(learner, { status: 201 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `LearnersDb` / `MembershipReader` interfaces are implemented by a thin
Prisma adapter (one method per query) — the service layer stays pure and the
in-memory mock in `tests/unit` doubles as the adapter contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.
