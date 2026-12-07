# Fees Module — API & Screen Contract

MVP vertical slice (Document 10, Document 22 §11.9). Source of truth for route
handlers, screens and tests. Permission codes come from
`prisma/rbac-catalog.json`; error codes from `src/lib/tenancy/errors.ts`. Every
route below is wrapped in the tenant context middleware described at the
bottom — services never accept a client-supplied `tenantId`. All fees endpoints
are gated by **`finance.fees.manage`** (the only fee permission in the catalog;
held by `SCHOOL_OWNER`, `FINANCE_OFFICER` and `SCHOOL_ADMIN`).

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "amount", "message": "Use at most 2 decimal places" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`MEMBERSHIP_INACTIVE` 403 · `TENANT_SUSPENDED` 403 · `NO_MEMBERSHIP` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

Money convention: amounts are `Decimal(14,2)` in Prisma, plain numbers in the
service layer (≤ 2 decimal places, validated with `Math.round(x*100)/100 === x`,
totals folded through `round2()` after every addition — no float drift). The
Prisma adapter maps numbers to `Prisma.Decimal` on the way in and out.

---

## 1. Create fee category

`POST /api/finance/fee-categories` — permission `finance.fees.manage`

```json
{ "code": "GEN", "name": "General Fees", "description": "Tuition and activity levies" }
```

Rules:
- `code` required, ≤ 30 chars, pattern `[\w./-]+`; unique per tenant + school
  (schema `@@unique([tenantId, schoolId, code])`) → duplicate gives `CONFLICT`.
- `name` required ≤ 80 chars; `description` optional ≤ 500 chars.
- Rows are created `isActive: true`.

`201` response: `{ "id", "code", "name", "description", "isActive": true }`.

## 2. Create fee structure

`POST /api/finance/fee-structures` — permission `finance.fees.manage`

```json
{ "name": "Grade 4 Term 1 Core", "termId": "clr8…", "classGroupId": "clr9…",
  "campusId": "cmp…", "notes": "Includes lunch programme" }
```

Rules:
- `termId` and `classGroupId` must exist **in the context tenant** → else `NOT_FOUND`.
- `academicYearId` is derived from the term; `educationLevelId` from the class
  group; `boardingType` defaults to `BOTH`; `totalAmount` starts at `0` and is
  recomputed on every item added (§3).
- Duplicate structure `name` for the same class + term within the tenant →
  `CONFLICT`. (Enforced by service pre-check + DB
  `@@unique([tenantId, schoolId, termId, classGroupId, name])` — schema gap
  closed 2026-12-07; MySQL treats NULL `classGroupId` as distinct, so the
  pre-check stays as backstop for school-wide structures.)
- `campusId`/`notes` are validated and recorded in the audit payload; the
  `fee_structures` table has no columns for them yet (see *Schema gaps*).

`201` response: structure snapshot (id, name, academicYearId, termId,
educationLevelId, classGroupId, boardingType, totalAmount, isActive).

## 3. Add fee structure item

`POST /api/finance/fee-structures/:id/items` — permission `finance.fees.manage`

```json
{ "name": "Tuition", "amount": 12000.50, "feeCategoryId": "clr7…", "sortOrder": 1, "isMandatory": true }
```

Rules:
- Structure fetched by id, then `assertSameTenant` — a structure from another
  tenant returns `403 CROSS_TENANT_BLOCKED`, never a silent 404.
- `amount` required, ≥ 0, at most 2 decimal places → else `VALIDATION_FAILED`
  (field `amount`); `sortOrder` optional whole number ≥ 0; `isMandatory`
  defaults to `true`.
- `feeCategoryId` optional; when given it must exist in the tenant → else `NOT_FOUND`.
- The structure's `totalAmount` is recomputed after every item write.

`201` response: item snapshot plus `"structureTotalAmount"` (the recomputed total).

## 4. Assign fee to learner

`POST /api/finance/fee-assignments` — permission `finance.fees.manage`

```json
{ "learnerId": "clr1…", "feeStructureId": "clr2…", "overrideAmount": 8500,
  "startDate": "2026-01-05", "endDate": "2026-04-03" }
```

Rules:
- Learner and structure are fetched by id with `assertSameTenant` (anti-IDOR);
  unknown ids → `NOT_FOUND`, other-tenant ids → `CROSS_TENANT_BLOCKED`.
- Duplicate **ACTIVE** assignment for the same learner + structure → `CONFLICT`.
  (Enforced by service pre-check + DB unique on `activeKey`, which only spans
  ACTIVE rows — schema gap closed 2026-12-07. Cancel via §4.1 to re-assign.)
- `overrideAmount` optional, ≥ 0, ≤ 2 dp; when present it replaces the
  structure's item lines at billing time (§7).
- `startDate` required ISO date; `endDate` optional and must be **after**
  `startDate` → else `VALIDATION_FAILED`.
- The assignment row inherits `termId` from the structure.

`201` response: assignment snapshot (id, learnerId, feeStructureId, termId,
customAmountOverride, status, assignedAt).

## 4.1 Cancel fee assignment

`POST /api/finance/fee-assignments/:id/cancel` — permission `finance.fees.manage`

Schema-gap closure companion (2026-12-07): the pair unique was replaced by an
active-only unique (`activeKey`), so cancelling frees the learner for
re-assignment.

- Unknown id → `404 NOT_FOUND`; another tenant's → `403 CROSS_TENANT_BLOCKED`;
  cancelling an already-`CANCELLED` row → `409 CONFLICT`.
- Sets `status = CANCELLED` and `activeKey = NULL`; audits
  `finance.fee_assignment_cancelled` with before/after snapshots.

`200` response: `{ id, learnerId, feeStructureId, status: "CANCELLED" }`.

## 5. List fee structures

`GET /api/finance/fee-structures?termId=…&classGroupId=…&academicYearId=…&isActive=true&page=1&pageSize=20`
— permission `finance.fees.manage`

Query is always intersected with `tenantId` from the context. `page` ≥ 1,
`pageSize` clamped to ≤ 100 (learners-module pagination). Response:
`{ rows, total, page, pageSize }`.

## 6. List fee assignments

`GET /api/finance/fee-assignments?learnerId=…&feeStructureId=…&termId=…&status=ACTIVE&page=1&pageSize=20`
— permission `finance.fees.manage`

Same scoping and pagination; `status` ∈ `ACTIVE | CANCELLED` (anything else is
ignored, returning all statuses). A `learnerId` from another tenant simply
matches nothing — lists never leak.

## 7. Learner term charges (billing adapter source of truth)

`GET /api/finance/learners/:learnerId/charges?termId=…` — permission `finance.fees.manage`

```json
{
  "learnerId": "clr1…", "termId": "clr8…", "currency": "KES",
  "lines": [
    { "description": "Tuition", "amount": 12000.50 },
    { "description": "Activity", "amount": 3000.25 },
    { "description": "Uniform Pack", "amount": 1500 },
    { "description": "Grade 4 Term 1 Boarding", "amount": 8500 }
  ],
  "total": 25000.75
}
```

**Billing adapter contract.** The billing module implements Invoice generation
*from* `computeLearnerTermCharges(ctx, db, { learnerId, termId })`:

- Every element of `lines` becomes one `InvoiceItem`
  (`description`, `unitAmount` = `amount`, `quantity` 1, `lineTotal` = `amount`)
  linked to the source `FeeStructureItem` where the line came from an item.
- `total` (exact, `round2`-stable) becomes `Invoice.totalAmount`; `currency`
  carries the schema default `"KES"`.
- Rules encoded by the function: only **ACTIVE** assignments count; the
  structure's term must equal the requested term; an assignment carrying
  `customAmountOverride` contributes exactly one line labelled with the
  structure name (its items are ignored). A learner with no matching
  assignments yields empty lines and total `0` — billing should still be able
  to produce an empty/zero draft or skip, per its own policy.
- Known behaviour (deliberate): `FeeStructure.isActive` is **not** filtered —
  deactivating a structure does not silently drop already-assigned learners
  from billing; cancel the assignment instead.
- Errors: missing learner/term → `NOT_FOUND`; other-tenant learner →
  `CROSS_TENANT_BLOCKED`; missing `learnerId`/`termId` → `VALIDATION_FAILED`.

---

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `finance.fee_category_created` | §1 | after: category snapshot |
| `finance.fee_structure_created` | §2 | after: structure snapshot + campusId/notes |
| `finance.fee_structure_item_added` | §3 | after: item snapshot + structureName, structureTotal, sortOrder |
| `finance.fee_assignment_created` | §4 | after: assignment snapshot + validityStart/validityEnd |
| `finance.fee_assignment_cancelled` | §4.1 | before: assignment snapshot; after: status CANCELLED, activeKey null |

Entity types: `FeeCategory`, `FeeStructure`, `FeeStructureItem`,
`LearnerFeeAssignment`. Reads (lists, charge computation) are not audited.

## Screen contract

**Fee structure builder** (Finance Officer):
term + class selects (context-tenant options only) → list of that class+term's
structures → per structure, an item grid (`name`, `feeCategory` select, `amount`
with 2-dp input, mandatory toggle, sort order) and a running `totalAmount`.
Submit enabled client-side when all required fields valid; the server
re-validates regardless. Rendered only for `finance.fees.manage` holders.

**Fee assignment screen** (Finance Officer):
learner search → the learner's active assignments for the selected term →
"Assign structure" opens the structure picker (term- and class-filtered) with
an optional override amount toggle (when on, the item preview collapses to a
single structure-level line mirroring §7) and validity dates. Conflicts from
double assignment surface the `CONFLICT` message inline.

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/finance/fee-structures/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & FeesDb = buildPrismaAdapter(prisma);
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
      const structure = await createFeeStructure(ctx, prismaAdapter, body);
      return Response.json(structure, { status: 201 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `FeesDb` / `MembershipReader` interfaces are implemented by a thin Prisma
adapter (one method per query) — the service layer stays pure and the
in-memory mock in `tests/unit/fees.test.ts` doubles as the adapter contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.

## Schema gaps — CLOSED (2026-12-07, `prisma/migrations/20261207120000_gap_closures`)

1. `fee_structures` now carries `@@unique([tenantId, schoolId, termId,
   classGroupId, name])` plus the previously missing `campusId`/`notes`
   columns (relations included).
2. `learner_fee_assignments` no longer blocks re-assignment: the pair unique
   became an index, and a nullable `activeKey` column with a single-column
   unique enforces the rule only while a row is ACTIVE (the service maintains
   it; §4.1 nulls it on cancel). `startDate`/`endDate` columns added.
3. `FeeStructureItem.sortOrder` and `AttendanceSession.note` columns added
   (the API already validated both).
