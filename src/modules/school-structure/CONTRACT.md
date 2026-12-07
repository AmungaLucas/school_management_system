# School-Structure Module — API & Screen Contract

MVP vertical slice 2 (plan day 9). Source of truth for route handlers, screens
and tests. Permission codes come from `prisma/rbac-catalog.json`; error codes
from `src/lib/tenancy/errors.ts`. Every route below is wrapped in the tenant
context middleware described at the bottom — services never accept a
client-supplied `tenantId`.

## Error envelope (all routes)

```json
{ "error": { "code": "CONFLICT", "message": "This class already has a lesson on day 1 between 08:00 and 09:00" } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`MEMBERSHIP_INACTIVE` 403 · `TENANT_SUSPENDED` 403 · `NO_MEMBERSHIP` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

---

## 1. Create academic year

`POST /api/school/years` — permission `school.years.manage`

Request body:

```json
{ "code": "2026", "name": "2026 Academic Year", "startDate": "2026-01-05", "endDate": "2026-12-18" }
```

Rules:
- `code` is a 4-digit calendar year, unique per tenant+school (schema
  `@@unique([tenantId, schoolId, code])`) → duplicate gives `409 CONFLICT`.
- `endDate` must be strictly after `startDate` → else `422 VALIDATION_FAILED`.
- New years start `PLANNED` and `isCurrent: false`; use set-current (3) to
  activate the school's working period — creation never auto-switches it.

`201` response: the year snapshot (id, code, name, startDate, endDate, status, isCurrent).

## 2. Create academic term

`POST /api/school/terms` — permission `school.years.manage`

```json
{ "academicYearId": "clr84…", "code": "2026-T1", "name": "Term 1",
  "startDate": "2026-01-05", "endDate": "2026-04-03" }
```

Rules:
- `academicYearId` must exist **in the context tenant** → else `NOT_FOUND`
  (a rival tenant's id returns `403 CROSS_TENANT_BLOCKED`).
- Term dates must sit inside the parent year's window (inclusive bounds) →
  outside dates give `422` with `fieldErrors` on `startDate`/`endDate`.
- `code` unique per tenant+year (`@@unique([tenantId, academicYearId, code])`) → `409`.

`201` response: the term snapshot (id, academicYearId, code, name, dates, status, isCurrent).

## 3. Set current academic year

`POST /api/school/years/:id/set-current` — permission `school.years.manage`

Clears `isCurrent` on **all** of the school's other years in one db call, then
flags the target, so exactly one year is current per school. Unknown id →
`404`; another tenant's year → `403 CROSS_TENANT_BLOCKED`. Response: the year
snapshot with `isCurrent: true`.

## 4. Set current academic term

`POST /api/school/terms/:id/set-current` — permission `school.years.manage`

Same pattern for terms: exactly one current term per school after the call.
Audit action is `school.current_period_set` for both endpoints.

## 5. Create education level

`POST /api/school/education-levels` — permission `school.classes.manage`

```json
{ "code": "G4", "name": "Grade 4", "sequence": 5 }
```

`sequence` is the display/progression order, integer ≥ 1 (PP1 … Grade 9 in CBE
schools). `code` unique per tenant+school → `409`. Created `isActive: true`.

## 6. Create class

`POST /api/school/classes` — permission `school.classes.manage`

```json
{ "academicYearId": "clr84…", "educationLevelId": "clr85…", "name": "Grade 4 - Blue",
  "stream": "Blue", "capacity": 45 }
```

Rules:
- `name` ≤ 60 chars; `capacity` integer 1–200; `stream` optional.
- Year and level must exist in the tenant (`404` otherwise).
- Duplicate class name **in the same academic year** → `409 CONFLICT`
  (schema `@@unique([tenantId, schoolId, academicYearId, name])`); the same
  name under a different year is allowed — classes recur every year.

`201` response: the class snapshot.

## 7. Create learning area

`POST /api/school/learning-areas` — permission `school.learningareas.manage`

```json
{ "code": "MATH-G4", "name": "Mathematics", "educationLevelId": "clr85…", "isCore": true }
```

`educationLevelId` optional (a school-wide area like PPI targets every level);
when given it must exist in the tenant. `code` unique per tenant+school →
`409`. `isCore` defaults to `true`; created `isActive: true`.

## 8. Upsert timetable slot

`PUT /api/school/timetable/slots` — permission `school.timetable.manage`

```json
{ "slotId": "clr90…", "termId": "clr86…", "classGroupId": "cls_1",
  "learningAreaId": "clr88…", "staffId": "clr89…",
  "dayOfWeek": 1, "startTime": "08:00", "endTime": "09:00", "classroom": "B2" }
```

Rules:
- `dayOfWeek` ∈ `1..5` (Monday–Friday) or `7` for Saturday schools.
- `startTime`/`endTime` are school-local 24-hour `HH:mm` strings with
  `startTime < endTime`.
- **Conflict detection (409 CONFLICT):**
  - the class already has a slot in the same term with an overlapping time on
    the same day — overlap is half-open (`startA < endB && startB < endA`), so
    `08:00-09:00` and `09:00-10:00` touch but never clash;
  - the assigned teacher is double-booked the same way, even across different
    classes;
  - with `slotId` present the call is a **replace**: the slot being replaced is
    excluded from both scans (moving 08:00→08:30 in the same cell is legal),
    the slot must exist in the tenant, and the audit action becomes
    `school.timetable_slot_updated`.
- Term, class, learning area (and teacher, when given) must exist in the
  tenant → `404 NOT_FOUND`.

`200` (replace) / `201` (create) response: the slot snapshot
(id, termId, classGroupId, learningAreaId, staffId, dayOfWeek, times, classroom).

## 9. List timetable

`GET /api/school/timetable?termId=…&classGroupId=…` — permission `school.settings.view`

Query is always intersected with `tenantId` from the context; `termId` and
`classGroupId` narrow the grid (the screen always sends both for a class grid,
`termId` only for a whole-school view). Rows are sorted by `dayOfWeek` then
`startTime` (Monday-first, chronological within the day). Response: array of
slot snapshots.

---

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `school.year_created` | POST /api/school/years | after: year snapshot |
| `school.term_created` | POST /api/school/terms | after: term snapshot |
| `school.current_period_set` | POST …/set-current (year or term) | after: code, name, isCurrent: true |
| `school.education_level_created` | POST /api/school/education-levels | after: level snapshot |
| `school.class_created` | POST /api/school/classes | after: class snapshot |
| `school.learning_area_created` | POST /api/school/learning-areas | after: area snapshot |
| `school.timetable_slot_created` | PUT /api/school/timetable/slots (no slotId) | after: slot snapshot |
| `school.timetable_slot_updated` | PUT /api/school/timetable/slots (slotId) | after: slot snapshot |

## Screen contract (setup wizard + timetable builder)

Wizard runs once per school onboarding, in order; each step gates the next:

| Step | Screen element | Source | Notes |
| --- | --- | --- | --- |
| 1 | Year form (code, name, start, end) | §1 | code hint `2026`; end after start |
| 2 | Terms list under the year (code, name, dates) | §2 | dates clipped to the year window; "Set current" action per row |
| 3 | Levels table (code, name, sequence) | §5 | drag-free sequence entry, ≥ 1 |
| 4 | Classes grid per year (name, level, stream, capacity) | §6 | duplicate-name error shown inline as 409 |
| 5 | Learning areas (code, name, level, core toggle) | §7 | core areas pre-suggested for CBE levels |
| 6 | Timetable grid per class+term | §8, §9 | day columns × time rows; a cell that would clash renders highlighted before submit (client mirrors §8 rules), server 409 remains the backstop |

Screens render only actions the context's permission set allows; the wizard
steps require `school.years.manage` / `school.classes.manage` /
`school.learningareas.manage` / `school.timetable.manage`, viewing needs
`school.settings.view`.

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/school/timetable/slots/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & SchoolStructureDb = buildPrismaAdapter(prisma);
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
      const slot = await upsertTimetableSlot(ctx, prismaAdapter, body);
      return Response.json(slot, { status: body.slotId ? 200 : 201 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `SchoolStructureDb` / `MembershipReader` interfaces are implemented by a
thin Prisma adapter (one method per query) — the service layer stays pure and
the in-memory mock in `tests/unit` doubles as the adapter contract. The
adapter should run `clearCurrentYearFlags`/`clearCurrentTermFlags` plus the
flag update inside one transaction (e.g. `prisma.$transaction`).

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.
