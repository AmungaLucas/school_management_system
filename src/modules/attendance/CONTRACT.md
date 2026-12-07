# Attendance Module — API & Screen Contract

MVP vertical slice (Document 08). Source of truth for route handlers, screens
and tests. Permission codes come from `prisma/rbac-catalog.json`; error codes
from `src/lib/tenancy/errors.ts`. Every route below is wrapped in the tenant
context middleware described at the bottom — services never accept a
client-supplied `tenantId`, and `schoolId` is derived from the context only.

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "marks[0].status", "message": "Status must be one of: PRESENT, ABSENT, LATE, EXCUSED" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

---

## 1. Create session

`POST /api/attendance/sessions` — permission `attendance.sessions.take`
(creating the daily register is part of taking it; the catalog has no separate
create code).

Request body:

```json
{ "classGroupId": "clr84...", "sessionDate": "2026-06-02", "note": "Short day - assembly" }
```

Rules:
- `sessionDate` is a Kenyan school-day ISO date `YYYY-MM-DD`; a future date is
  rejected (Kenya is UTC+3 all year, so "today" is evaluated at that offset).
- One session per class per day (schema `@@unique([tenantId, classGroupId,
  sessionDate])`): a second same-day session → `409 CONFLICT`.
- `classGroupId` must exist **in the context tenant** → else `404 NOT_FOUND`.
- `note` is accepted and audited, but the MVP schema has no session-note
  column (gap reported; it is not persisted on the row).

`201` response:

```json
{ "id": "ses_1", "classGroupId": "cls_1", "sessionDate": "2026-06-02",
  "status": "PENDING", "takenByStaffId": null, "takenAt": null, "createdAt": "..." }
```

## 2. Start session

`POST /api/attendance/sessions/:id/start` — permission `attendance.sessions.take`

Transition `PENDING → IN_PROGRESS`. Starting twice or completing a pending
session directly → `409 CONFLICT`. Response: the session snapshot with
`status: "IN_PROGRESS"`.

## 3. Complete session

`POST /api/attendance/sessions/:id/complete` — permission `attendance.sessions.take`

Transition `IN_PROGRESS → COMPLETED`, stamping `takenAt` (submission time).
Completing from `PENDING` → `409 CONFLICT` ("Start the session before
completing it"); completing twice → `409 CONFLICT`.

## 4. Take register

`POST /api/attendance/sessions/:id/register` — permission `attendance.sessions.take`

Request body:

```json
{ "sessionId": "ses_1",
  "marks": [ { "learnerId": "lrn_1", "status": "PRESENT" },
             { "learnerId": "lrn_2", "status": "ABSENT" },
             { "learnerId": "lrn_3", "status": "LATE", "note": "Bus delay" },
             { "learnerId": "lrn_4", "status": "EXCUSED", "note": "School trip" } ] }
```

Rules:
- Session must exist in the context tenant (`403 CROSS_TENANT_BLOCKED`
  otherwise, `404` when it does not exist) and must not be `COMPLETED`
  (`409 CONFLICT`).
- Only learners with an **ACTIVE enrolment** in the session's class may be
  marked; any other id → `422 VALIDATION_FAILED` on `marks[i].learnerId`, and
  nothing is written.
- `status` ∈ `PRESENT | ABSENT | LATE | EXCUSED`; each learner appears at most
  once per submission; `note` persists in the record's `reason` column (the
  schema names it `reason`).
- Marks are upserted on `@@unique([tenantId, sessionId, learnerId])` —
  re-submitting a register corrects existing rows instead of duplicating them.

`200` response:

```json
{ "sessionId": "ses_1", "status": "IN_PROGRESS", "marksSubmitted": 4,
  "records": [ { "id": "rec_1", "sessionId": "ses_1", "learnerId": "lrn_1",
                 "status": "PRESENT", "reason": null, "recordedAt": "..." } ] }
```

## 5. Correct a record

`PATCH /api/attendance/records/:id` — permission `attendance.records.update`

```json
{ "recordId": "rec_2", "status": "LATE", "reason": "Arrived 09:20, bus delay" }
```

Rules:
- The record and its session are tenant-asserted (`assertSameTenant`).
- Correcting a record whose session is `COMPLETED` requires a non-empty
  `reason` → `422 VALIDATION_FAILED` without one (`note` is accepted as an
  alias for `reason` and lands in the same column).
- Writes `attendance.record_corrected` with before/after payloads.

`200` response: `{ "id": "rec_2", "sessionId": "ses_1", "learnerId": "lrn_2",
"status": "LATE", "reason": "Arrived 09:20, bus delay" }`.

## 6. List sessions

`GET /api/attendance/sessions?classGroupId=cls_1&dateFrom=2026-06-01&dateTo=2026-06-30&page=1&pageSize=20`
— permission `attendance.sessions.view`

Query is always intersected with `tenantId` from the context (list queries
spread `scopedTenantWhere(ctx)`); date bounds are inclusive; `pageSize` capped
at 100. Response: `{ rows: [ sessionSnapshot ], total, page, pageSize }`.

## 7. Class attendance report

`GET /api/attendance/reports/classes/:classGroupId?dateFrom=2026-06-01&dateTo=2026-06-30`
— permission `attendance.reports.view`

```json
{ "classGroupId": "cls_1", "className": "Grade 4 - Blue",
  "dateFrom": "2026-06-01", "dateTo": "2026-06-03",
  "sessionsCount": 3,
  "marks": { "present": 6, "absent": 2, "late": 3, "excused": 1 },
  "markedCount": 12,
  "attendanceRate": 0.8182 }
```

Report rule: `attendanceRate = (PRESENT + LATE) / (PRESENT + ABSENT + LATE)`.
**EXCUSED is excluded from the denominator** — an excused non-attendance is an
approved absence (sick bay, school trip) and must not penalise the class rate.
When no markable records exist the rate is `0`. The rate is rounded to 4
decimal places.

---

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `attendance.session_created` | POST /api/attendance/sessions | after: classGroupId, sessionDate, PENDING, note |
| `attendance.session_started` | POST .../start | before: PENDING, after: IN_PROGRESS |
| `attendance.session_completed` | POST .../complete | before: IN_PROGRESS, after: COMPLETED + takenAt |
| `attendance.register_taken` | POST .../register (once per call, never per mark) | after: classGroupId, sessionDate, per-status totals, marksSubmitted |
| `attendance.record_corrected` | PATCH /api/attendance/records/:id | before: prior status/reason, after: new status/reason + sessionStatus |

Audit rows carry `tenantId` and `actorUserId` from the context; no client
input can set them.

## Screen contract (register-taking screen)

| Screen element | Source / behaviour |
| --- | --- |
| Class + date picker | `POST /api/attendance/sessions` with `classGroupId`, `sessionDate`; `409 CONFLICT` shows "register already exists for this day" with a link to the existing session |
| Learner grid | rows = learners with an ACTIVE enrolment in the class (`listEnrolledLearnerIds` feeds the grid server-side); one row per learner, never a free-text learner field |
| Status buttons per learner | `PRESENT / ABSENT / LATE / EXCUSED` radio-style buttons, default `PRESENT`; `LATE`/`EXCUSED` reveal a note field (≤ 500 chars) |
| Submit register | `POST /api/attendance/sessions/:id/register` with the full marks array; 422 fieldErrors map back onto grid rows (`marks[i].learnerId`) |
| Start / Complete actions | `POST .../start` then `POST .../complete`; disabled unless the context holds `attendance.sessions.take`; Complete disabled until marks cover the enrolled grid |
| Corrections mode | on a COMPLETED session the grid becomes read-only; tapping a cell opens the correction dialog (`PATCH /api/attendance/records/:id`) whose reason field is mandatory, matching the 422 rule |
| Report tab | `GET /api/attendance/reports/classes/:classGroupId` renders count + rate; shows the "EXCUSED excluded from the denominator" caption next to the rate |

Screens render only actions the context's permission set allows: `TEACHER`
(seated view-only) sees the grid without status buttons; `PARENT` sees only
the report for linked learners.

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/attendance/sessions/[id]/register/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & AttendanceDb = buildPrismaAdapter(prisma);
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return Unauthorized();
  const ctx = await resolveTenantContext(prismaAdapter, {
    userId: session.user.id, tenantId: tenantFromRequest(req),
    ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
  });
  const body = await req.json();
  return runInTenantContext(ctx, async () => {
    try {
      const result = await takeRegister(ctx, prismaAdapter, { sessionId: (await params).id, ...body });
      return Response.json(result, { status: 200 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `AttendanceDb` / `MembershipReader` interfaces are implemented by a thin
Prisma adapter (one method per query) — the service layer stays pure and the
in-memory mock in `tests/unit` doubles as the adapter contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.
