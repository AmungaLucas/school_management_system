# Assessment Module — API & Screen Contract

MVP vertical slice 3: assessment periods per term, mark recording for enrolled
learners and the learner assessment report. Source of truth for route handlers,
screens and tests. Permission codes come from `prisma/rbac-catalog.json`; error
codes from `src/lib/tenancy/errors.ts`. Every route below is wrapped in the
tenant context middleware described at the bottom — services never accept a
client-supplied `tenantId`.

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "score", "message": "Score must be between 0 and 100" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`MEMBERSHIP_INACTIVE` 403 · `TENANT_SUSPENDED` 403 · `NO_MEMBERSHIP` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

## Period lifecycle

```
PLANNED ──open──▶ OPEN ──close──▶ CLOSED      (forward only, no reopening)
```

Marks can be entered **only while a period is OPEN** — on `PLANNED` or
`CLOSED` the service answers `409 CONFLICT`.

---

## 1. Create assessment period

`POST /api/assessment/periods` — permission `assessment.periods.manage`

Request body:

```json
{
  "termId": "trm_1",
  "name": "Mid Term",
  "startDate": "2026-02-10",
  "endDate": "2026-02-14"
}
```

Rules:
- `termId` must exist **in the context tenant** → else `404 NOT_FOUND`.
- `startDate` / `endDate` are ISO calendar dates; `endDate` must be strictly
  after `startDate` (`422`), and both must fall **within the term's date
  range** — a well-formed period outside the term is `409 CONFLICT`.
- Period name is unique per term
  (schema `@@unique([tenantId, schoolId, termId, name])`) → `409 CONFLICT`.
- New periods start in status `PLANNED`.

`201` response: the period snapshot (id, termId, name, startDate, endDate, status).

## 2. Open assessment period

`POST /api/assessment/periods/:id/open` — permission `assessment.periods.manage`

Transition `PLANNED → OPEN` only. No request body.

- Unknown id → `404 NOT_FOUND`; another tenant's id → `403 CROSS_TENANT_BLOCKED`.
- Already `OPEN` or already `CLOSED` → `409 CONFLICT` (closed periods are
  never reopened; corrections go through mark re-entry while open next time).

`200` response: the updated period snapshot.

## 3. Close assessment period

`POST /api/assessment/periods/:id/close` — permission `assessment.periods.manage`

Transition `OPEN → CLOSED` only.

- Closing a `PLANNED` period → `409 CONFLICT` ("has not been opened yet").
- Closing twice → `409 CONFLICT` ("already closed").

`200` response: the updated period snapshot.

## 4. Enter / update mark

`PUT /api/assessment/records` — permission `assessment.records.record`

Request body:

```json
{
  "learnerId": "lrn_1",
  "learningAreaId": "are_1",
  "periodId": "per_1",
  "score": 78.5,
  "comment": "Good grasp of fractions; revise multiplication tables."
}
```

Rules:
- The period must be **OPEN** — entering on `PLANNED`/`CLOSED` → `409 CONFLICT`.
- `learningAreaId` must exist in the context tenant → else `404 NOT_FOUND`.
- The learner must have an **ACTIVE enrolment** for the period's academic
  year (resolved through the period's term). No enrolment row → `404 NOT_FOUND`
  (documented decision: the enrolment the operation depends on does not exist);
  an inactive enrolment (`TRANSFERRED_OUT`/`WITHDRAWN`/`COMPLETED`) → `409 CONFLICT`.
- `score` is a number 0–100 with at most 2 decimal places (stored as
  `Decimal(7,2)`) → violations `422 VALIDATION_FAILED`.
- `comment` is optional free text, ≤ 300 characters, stored in
  `AssessmentRecord.remarks`.
- **Upsert semantics**: re-entering a mark for the same learner + period +
  learning area updates the existing row
  (schema `@@unique([tenantId, learnerId, learningAreaId, assessmentPeriodId])`)
  and writes `assessment.mark_updated` with before/after payloads; the first
  entry writes `assessment.mark_recorded`.
- `grade` is left `null` in MVP — the CBE rubric/grade mapping is post-MVP.
  `recordedByStaffId` is resolved from the acting user's staff record by the
  app adapter when available.

`200` response: the record snapshot (id, learnerId, learningAreaId,
assessmentPeriodId, score, grade, remarks, recordedAt).

## 5. Marks-entry grid (class × period)

`GET /api/assessment/records?classGroupId=…&periodId=…` — permission `assessment.records.view`

Query is always intersected with `tenantId` from the context; the period is
fetched and `assertSameTenant` applied. Records are joined through enrolments:
every mark of a learner enrolled in the class group appears in the grid.

`200` response:

```json
{
  "period": { "id": "per_1", "name": "Mid Term", "status": "OPEN",
              "startDate": "2026-02-10T00:00:00.000Z", "endDate": "2026-02-14T00:00:00.000Z" },
  "rows": [
    { "learnerId": "lrn_1", "learningAreaId": "are_1", "score": 78.5,
      "grade": null, "remarks": "Good grasp of fractions", "recordedAt": "…" }
  ],
  "total": 1
}
```

Missing `classGroupId` → `422`; missing `periodId` → `422`; a period from
another tenant → `403 CROSS_TENANT_BLOCKED`.

## 6. Learner assessment report

`GET /api/assessment/reports/learners/:learnerId?periodId=…` — permission `assessment.reports.view`

All recorded learning areas for the learner in the period, with the total and
the average (both rounded to 2 decimals; average over the areas that carry a
score).

`200` response:

```json
{
  "learnerId": "lrn_1",
  "period": { "id": "per_1", "name": "Mid Term", "status": "OPEN" },
  "areas": [
    { "learningAreaId": "are_1", "learningAreaCode": "ENG", "learningAreaName": "English",
      "score": 80, "grade": null, "remarks": "Strong comprehension", "recordedAt": "…" },
    { "learningAreaId": "are_2", "learningAreaCode": "MAT", "learningAreaName": "Mathematics",
      "score": 65.5, "grade": null, "remarks": null, "recordedAt": "…" }
  ],
  "recordedAreas": 2,
  "scoredAreas": 2,
  "totalScore": 145.5,
  "averageScore": 72.75
}
```

**Rank / class position is OUT of MVP scope and intentionally absent** — the
service never computes or returns a rank field.

---

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `assessment.period_created` | POST /api/assessment/periods | after: period snapshot |
| `assessment.period_opened` | POST /api/assessment/periods/:id/open | before/after: `{ status }` |
| `assessment.period_closed` | POST /api/assessment/periods/:id/close | before/after: `{ status }` |
| `assessment.mark_recorded` | PUT /api/assessment/records (first entry) | after: learnerId, learningAreaId, assessmentPeriodId, score, remarks |
| `assessment.mark_updated` | PUT /api/assessment/records (re-entry) | before/after: learnerId, learningAreaId, assessmentPeriodId, score, remarks |

`listRecords` and `learnerReport` are reads and write no audit rows.

## Screen contract (marks-entry grid — class × learning area × period)

| Screen element | Source | Rules |
| --- | --- | --- |
| Period selector | `GET` periods of the term (status chip: PLANNED/OPEN/CLOSED) | Only OPEN periods accept entry; CLOSED renders read-only |
| Class selector | `classGroupId` | context-tenant class groups only |
| Grid rows | learners enrolled in the class (enrolments for the period's academic year) | absent enrolment → learner not eligible for entry |
| Grid columns | learning areas of the school | one editable score cell per learner × area × period |
| Score cell | `score` | numeric 0–100, max 2 decimals; invalid input blocked client-side, re-checked server-side (`422`) |
| Comment cell | `comment` | ≤ 300 chars → `remarks` |
| Save | `PUT /api/assessment/records` per cell | re-entry overwrites (`assessment.mark_updated`); grid refreshes from `GET /api/assessment/records` |
| Report view | `GET /api/assessment/reports/learners/:learnerId?periodId=…` | total + average; no rank in MVP |

Screens render only actions the context's permission set allows: creating,
opening and closing periods needs `assessment.periods.manage`; the editable
grid needs `assessment.records.record`; read-only grids and reports need
`assessment.records.view` / `assessment.reports.view`.

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/assessment/records/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & AssessmentDb = buildPrismaAdapter(prisma);
export async function PUT(req: Request) {
  const session = await auth();
  if (!session) return Unauthorized();
  const ctx = await resolveTenantContext(prismaAdapter, {
    userId: session.user.id, tenantId: tenantFromRequest(req),
    ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
  });
  const body = await req.json();
  return runInTenantContext(ctx, async () => {
    try {
      const record = await enterMark(ctx, prismaAdapter, body);
      return Response.json(record, { status: 200 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `AssessmentDb` / `MembershipReader` interfaces are implemented by a thin
Prisma adapter (one method per query) — the service layer stays pure and the
in-memory mock in `tests/unit` doubles as the adapter contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.
