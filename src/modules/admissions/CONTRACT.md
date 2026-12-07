# Admissions Module — API & Screen Contract

MVP vertical slice (enquiry pipeline → applications → decisions → conversion
into enrolled learners). Source of truth for route handlers, screens and
tests. Permission codes come from `prisma/rbac-catalog.json`; error codes from
`src/lib/tenancy/errors.ts`. Every route below is wrapped in the tenant
context middleware described at the bottom — services never accept a
client-supplied `tenantId`.

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "guardianPhone", "message": "Enter a Kenyan mobile number, e.g. 0712 345 678" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`MEMBERSHIP_INACTIVE` 403 · `TENANT_SUSPENDED` 403 · `NO_MEMBERSHIP` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

---

## 1. Log an enquiry

`POST /api/admissions/enquiries` — permission `admissions.enquiries.manage`

Request body (field names mirror the `AdmissionEnquiry` model):

```json
{
  "enquirerName": "Grace Otieno",
  "phoneNumber": "0712 345 678",
  "email": "grace.otieno@example.com",
  "learnerName": "Amina Otieno",
  "educationLevelId": "lvl_primary",
  "source": "WALK_IN",
  "notes": "Visited the office on open day",
  "nextFollowUpAt": "2026-02-01"
}
```

Rules:
- `enquirerName` required, ≤ 120 chars; `phoneNumber` required and normalized
  to `+2547/1XXXXXXXX` (07…/01…/+254… accepted — same helper as learners).
- `source` ∈ `WALK_IN | PHONE | WHATSAPP | WEBSITE | REFERRAL | OTHER`
  (defaults to `OTHER` when omitted).
- `nextFollowUpAt` optional ISO date (`YYYY-MM-DD`); surfaces in the
  follow-up column of the enquiry log.

`201` response: the enquiry snapshot (status `NEW`).

## 2. Progress an enquiry

`POST /api/admissions/enquiries/:id/progress` — permission `admissions.enquiries.manage`

```json
{ "status": "FOLLOW_UP" }
```

`status` ∈ `FOLLOW_UP | CONVERTED | CLOSED` (the target state). Transition
rules — invalid ones return `409 CONFLICT` with a message naming from→to:

```
NEW         ──▶ FOLLOW_UP            ──▶ CONVERTED (terminal)
    └──────────────▶ CLOSED (terminal)
```

- `CLOSED` straight from `NEW` covers duplicate/spam walk-ins.
- `CONVERTED` is only accepted when the enquiry has produced an application
  (see endpoint 4, which sets it automatically). Without that link:
  `409 CONFLICT`.
- Cross-tenant `:id` → `403 CROSS_TENANT_BLOCKED` (anti-IDOR backstop).

## 3. Enquiry log

`GET /api/admissions/enquiries?status=FOLLOW_UP&page=1&pageSize=20` —
permission `admissions.enquiries.view`

Query is always intersected with `tenantId` from the context. `pageSize`
capped at 100. Response: `{ rows, total, page, pageSize }`.

## 4. Create an application

`POST /api/admissions/applications` — permission `admissions.applications.create`

```json
{
  "firstName": "Amina", "middleName": "Wanjiku", "lastName": "Otieno",
  "dateOfBirth": "2016-03-14", "gender": "FEMALE",
  "educationLevelId": "lvl_primary", "academicYearId": "ayr_2026",
  "targetClassGroupId": "cls_1",
  "guardianName": "Grace Otieno", "guardianPhone": "0712 345 678",
  "enquiryId": "enq_1", "previousSchool": "Kilimani Primary"
}
```

Rules:
- Applicant names letters-only ≤ 80; `dateOfBirth` required ISO date with age
  2–21 **at application**; `gender` ∈ `MALE | FEMALE | OTHER`.
- `targetClassGroupId` must exist **in the context tenant** → else `NOT_FOUND`
  (a class id from another tenant is indistinguishable from a missing one).
- `guardianName` + `guardianPhone` required; phone normalized to
  `+2547/1XXXXXXXX`.
- `enquiryId` optional; when given the enquiry must belong to the tenant and
  is moved to `CONVERTED`. An enquiry that already produced an application →
  `409 CONFLICT`.
- `applicationNumber` is generated as `APP/<year>/<seq>` (schema
  `@@unique([tenantId, applicationNumber])` is the backstop); the application
  starts at `RECEIVED`.

`201` response: the application snapshot.

## 5. Record a decision

`POST /api/admissions/applications/:id/decide` — permission `admissions.applications.decide`

```json
{ "decision": "ACCEPTED", "notes": "Passed interview", "decidedAt": "2026-03-02" }
```

`decision` ∈ `UNDER_REVIEW | INTERVIEW_SCHEDULED | WAITLISTED | ACCEPTED |
REJECTED | WITHDRAWN`. Every decision **appends** an `AdmissionDecision` row
(history is kept, never overwritten) and moves the application status.
`decidedByUserId` defaults to the acting user.

State machine — invalid transitions return `409 CONFLICT` with a message
naming from→to (e.g. `Cannot decide application from RECEIVED to ACCEPTED`):

```
RECEIVED            ──▶ UNDER_REVIEW
RECEIVED            ──▶ WITHDRAWN
UNDER_REVIEW        ──▶ INTERVIEW_SCHEDULED | WAITLISTED | ACCEPTED | REJECTED | WITHDRAWN
INTERVIEW_SCHEDULED ──▶ WAITLISTED | ACCEPTED | REJECTED | WITHDRAWN
WAITLISTED          ──▶ ACCEPTED | REJECTED | WITHDRAWN
```

- `WITHDRAWN` is allowed from **every non-terminal** state (the family pulls
  out at any point).
- `ACCEPTED`, `REJECTED`, `WITHDRAWN` (and `CONVERTED`, after endpoint 6) are
  **terminal** — deciding a terminal application → `409 CONFLICT`.

## 6. Decision history

`GET /api/admissions/applications/:id/decisions` — permission `admissions.applications.view`

List of the recorded decision rows **in the order they were recorded**
(insertion order — decisions may carry a backdated `decidedAt`, so history
must not re-sort by it; the Prisma adapter should `ORDER BY` the row's
insertion sequence). Cross-tenant `:id` →
`403 CROSS_TENANT_BLOCKED`.

## 7. Application list

`GET /api/admissions/applications?status=UNDER_REVIEW&page=1&pageSize=20` —
permission `admissions.applications.view`

Same pagination contract as endpoint 3. Response: `{ rows, total, page, pageSize }`.

## 8. Convert an accepted application into a learner

`POST /api/admissions/applications/:id/convert` — **double permission**:
`admissions.applications.convert` **AND** `learners.create`

The double guard is deliberate: the action **creates a Learner row** through
the learners service, so the actor must hold the learners-side code too.
Both codes are checked before any write, so a caller missing either gets one
clean `403 PERMISSION_DENIED` and nothing is written.

No request body. Behavior:
- Application must be `ACCEPTED` and not already converted → otherwise
  `409 CONFLICT` (`already converted` / `Only ACCEPTED applications can be
  converted`).
- Calls the **real** learners service (`registerLearner`) with the applicant
  biodata, `classGroupId = targetClassGroupId` and
  `admissionDate = ACCEPTED decision date (or today)`. The learner gets a
  generated admission number `ADM/<year>/<seq>`, an ACTIVE enrolment in the
  target class, and the standard `learner.registered` audit entry.
- On success the application's `convertedLearnerId` column (the real schema
  column) is set and the status moves to `CONVERTED`; audit
  `admission.application_converted` carries `learnerId`.
- If `registerLearner` fails (e.g. `VALIDATION_FAILED`), the error propagates
  unchanged and the application **stays ACCEPTED** — nothing has been written
  on the admissions side.

`200` response: the application snapshot (`status: "CONVERTED"`) plus
`learnerId` and `admissionNumber`.

---

## State machines (text)

Enquiry (`EnquiryStatus`) — terminal states: `CONVERTED`, `CLOSED`:

```
            ┌────────────── CLOSED (terminal)
            │
NEW ──▶ FOLLOW_UP ──▶ CONVERTED (terminal; requires / creates an application link)
│
└────────▶ CLOSED (duplicate/spam walk-ins)
```

Application (`ApplicationStatus`) — terminal states: `ACCEPTED`, `REJECTED`,
`WITHDRAWN`, `CONVERTED`:

```
RECEIVED ──▶ UNDER_REVIEW ──▶ INTERVIEW_SCHEDULED ──▶ WAITLISTED ──▶ ACCEPTED (terminal)
    │            │                 │                  │               │
    │            └────▶ WAITLISTED ┴────▶ REJECTED ◀──┘               ▼
    │                                                     CONVERTED (terminal, via conversion)
    └────────────▶ WITHDRAWN (terminal; allowed from every non-terminal state)
```

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `admission.enquiry_created` | POST /api/admissions/enquiries | after: enquiry snapshot |
| `admission.enquiry_progressed` | POST /api/admissions/enquiries/:id/progress | before: `{ status }`, after: `{ status }` |
| `admission.application_created` | POST /api/admissions/applications | after: application snapshot + enquiryId |
| `admission.decision_recorded` | POST /api/admissions/applications/:id/decide | before: `{ applicationId, status }`, after: `{ applicationId, status, notes, decidedAt }` |
| `admission.application_converted` | POST /api/admissions/applications/:id/convert | before: `{ status: "ACCEPTED" }`, after: `{ status: "CONVERTED", learnerId, admissionNumber, applicationNumber }` |
| `learner.registered` | (from the learners service during conversion) | after: learner snapshot + classGroupId |

Audit rows never contain plaintext secrets.

## Screen mapping

| Screen / element | Endpoints | Permissions | Notes |
| --- | --- | --- | --- |
| Enquiry log (table with status chips + next-follow-up column, "Log enquiry" and "Progress" actions) | 1, 2, 3 | `admissions.enquiries.manage` to write, `admissions.enquiries.view` to read | Progress button offers only legal targets (`FOLLOW_UP`/`CLOSED` from NEW; `CONVERTED`/`CLOSED` from FOLLOW_UP); `CONVERTED` disabled with a tooltip until an application exists |
| Application review desk (applicant cards + decision buttons) | 4, 5, 6, 7 | `admissions.applications.create` / `decide` / `view` | Decision buttons render from the state machine: RECEIVED shows "Start review" (+ Withdraw); UNDER_REVIEW shows Interview / Waitlist / Accept / Reject / Withdraw; terminal applications show a read-only badge and no buttons |
| Decision history drawer on the application detail | 6 | `admissions.applications.view` | Appended rows, never overwritten |
| Conversion confirmation dialog ("Enrol Amina Otieno into Grade 4 - Blue?") | 8 | `admissions.applications.convert` + `learners.create` | Dialog disabled unless status is ACCEPTED; confirms target class, shows the generated `ADM/...` number after success. A user holding only one of the two codes never sees the button (screen mirrors the service's double guard) |

## Schema gaps (for the next prisma migration — this module does not edit the schema)

1. `AdmissionApplication` has no columns for `enquiryId`, `targetClassGroupId`,
   `guardianName`, `guardianPhone`, `previousSchool`. The service contract
   needs them (the enquiry→application link drives the enquiry `CONVERTED`
   state; the target class drives conversion; the guardian is captured for
   enrolment). They are carried as documented extension fields on
   `AdmissionApplicationRow` / `AdmissionsDbPort` until migrated.
2. `enum ApplicationStatus` lacks `CONVERTED`. Conversion sets the
   application status to `CONVERTED`; the enum needs
   `ALTER TYPE "ApplicationStatus" ADD VALUE 'CONVERTED';` (row-level status
   type in code is widened to `ApplicationRowStatus` meanwhile).
3. `AdmissionEnquiry.phoneNumber` is a required column, so the enquiry
   validator requires (and normalizes) it even though a walk-in may not offer
   one voluntarily — reception captures a contact before saving.
4. `Learner.admissionApplicationId` (inverse pointer) is not populated by the
   learners service; the admissions side stores `convertedLearnerId` on the
   application, which is the authoritative link for MVP.

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/admissions/applications/[id]/convert/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & AdmissionsDbPort = buildPrismaAdapter(prisma);
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const session = await auth();
  if (!session) return Unauthorized();
  const ctx = await resolveTenantContext(prismaAdapter, {
    userId: session.user.id, tenantId: tenantFromRequest(req),
    ipAddress: req.headers.get("x-forwarded-for") ?? undefined,
  });
  const { id } = await params;
  return runInTenantContext(ctx, async () => {
    try {
      const result = await convertApplication(ctx, prismaAdapter, id);
      return Response.json(result);
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `AdmissionsDbPort` / `MembershipReader` interfaces are implemented by a
thin Prisma adapter (one method per query) — the service layer stays pure and
the in-memory mock in `tests/unit/admissions.test.ts` implements **both**
`AdmissionsDbPort` and `LearnersDb` with one object, which doubles as the
adapter contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.
