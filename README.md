# SchoolManSys — MVP Code Package

Multi-tenant school management SaaS for Kenya (CBE curriculum). This package is
the complete backend service layer — tenancy core, 9 feature modules, the Prisma
adapter — plus 13 server-rendered reference screens and **188 passing tests
(13 suites)**. Route handlers bolt it into a Next.js App Router repo via
`src/adapters/` — see `src/adapters/route-handlers.md`.

## Layout

```
prisma/            schema.prisma (47 models), rbac-catalog.json, seed.ts,
                   migrations/20261207120000_gap_closures (MySQL migration)
src/lib/tenancy/   errors.ts, tenant-context.ts (AsyncLocalStorage), guard.ts
src/modules/       learners, attendance, assessment, school-structure,
                   fees, billing, admissions, identity, platform
src/ui/            kit.tsx (pure components), styles.css (design system)
src/app/           13 screens as App Router pages (page.tsx + screen.tsx each)
src/adapters/      prisma-adapter.ts (167 port methods), with-tenant.ts, route-handlers.md
tests/unit/        11 suites, node:test, in-memory mocks (no DB needed)
tests/ui/          2 suites rendering every screen with renderToString (react 19)
tests/rbac/        catalog invariants (vitest)
tests/tenancy/     DB-level isolation gate (vitest, needs MySQL)
assets/            check_rbac_catalog.py, run-unit-tests.sh, PDF generator
MVP_Definition_and_Build_Plan.pdf   the plan this code implements
BUILD_REPORT.md    team-lead build report (waves, verification, gaps)
package.json       dev deps for the test harness (react 19, esbuild)
```

## Quick start (in your repo)

1. Copy `prisma/`, `src/`, `tests/`, `package.json` into the app repo (or push
   this folder straight to GitHub — see "Git" below).
2. `npm install` (dev deps: react 19 + esbuild for the UI smoke tests) ·
   `npm i @prisma/client`
3. Set `DATABASE_URL` (see `.env.example`), then
   `npx prisma migrate dev && npx prisma db seed`
   (seed needs `PLATFORM_ADMIN_EMAIL`/`PLATFORM_ADMIN_PASSWORD`, optional `SEED_DEMO=1`).
4. Tests (no DB): `bash assets/run-unit-tests.sh` — runs 13 suites, including
   renderToString smoke tests for every screen and a transform check of all
   28 TSX files. UI tests need `npm install` first (react + esbuild).
5. Wire routes with `withTenantHandler` — reference files in `src/adapters/`.
6. Compiler note: services import with explicit `.ts` extensions. Use a
   bundler (Turbopack/webpack/tsx/vitest) or set `allowImportingTsExtensions`.

## Screens (App Router pages, server-rendered references)

Each route is `src/app/<route>/page.tsx` (thin loader over real services +
adapter ports) and `screen.tsx` (pure component, tested with renderToString).
Screens render ONLY the actions the context's permission set allows.

| Route | Screen | CONTRACT |
| --- | --- | --- |
| `/learners` | list + filters | learners §2 |
| `/learners/new` | register-learner form (identifiers, guardians, Kenyan phone) | learners §1 |
| `/learners/[id]` | biodata + Exit action (`learners.archive`) | learners §3–4 |
| `/attendance/register` | roll-call grid, corrections mode, class report | attendance screen contract |
| `/assessment/marks` | marks-entry grid, OPEN-period gating, report (no rank) | assessment §5–6 |
| `/school/setup` | setup wizard steps 1–6 incl. timetable | school-structure screen contract |
| `/finance/fees/structures` | fee structure builder with running total | fees screen contract |
| `/finance/fees/assignments` | assignment + override preview + cancel | fees §4, §4.1 |
| `/finance/invoices/run` | charge preview via `listChargeLines`, DRAFT→ISSUE | billing §1–3 |
| `/finance/payments` | payment desk: M-Pesa box, confirm, allocation, receipt | billing §4–7 |
| `/admissions/desk` | enquiry log, state-machine decisions, conversion dialog | admissions screen mapping |
| `/team` | staff directory, token-once invite, roles, audit viewer | identity screen contract |
| `/platform/tenants` | platform console: filters, provisioning wizard, lifecycle | platform screen contract |

## Module map

| Module | Port | Key operations | Permissions |
| --- | --- | --- | --- |
| platform | PlatformDb | provisionTenant, suspend/reactivate/archive | platform.* |
| identity | IdentityDb | invitations (sha256 tokens), memberships, roles, audit | identity.* |
| school-structure | SchoolStructureDb | years/terms/current, levels, classes, areas, timetable w/ conflict detection | school.* |
| learners | LearnersDb | register (ADM numbers), list/get, archive | learners.* |
| attendance | AttendanceDb | sessions, register, corrections, class report | attendance.* |
| assessment | AssessmentDb | periods (PLANNED→OPEN→CLOSED), marks, learner report | assessment.* |
| fees | FeesDb | categories, structures, assignments, computeLearnerTermCharges | finance.fees.manage |
| billing | BillingDb | invoices, M-Pesa payments, allocations, receipts | finance.invoices/payments/receipts.* |
| admissions | AdmissionsDbPort | enquiries, applications, decisions, convert→learner | admissions.* (+ learners.create) |

## Git

Published at **https://github.com/AmungaLucas/school_management_system**
(remote `origin` is set; `main` tracks it). The history:

1. Baseline — tenancy core, RBAC catalog, Prisma schema, adapter, tenancy/rbac suites
2. Schema gap closure — migration 20261207120000 + activeKey fee assignments
3. UI wave — 13 contract screens, kit, server pages, smoke tests; runner v2
4. Docs — README screens + git sections; BUILD_REPORT UI wave + closure
5. Docs — repo published

Run `git log --oneline` for the exact SHAs.

## Invariants enforced everywhere

- `tenantId`/`schoolId` come only from the resolved context — never client input.
- Lists spread `scopedTenantWhere(ctx)`; by-id access runs `assertSameTenant`.
- Every state change writes an audit entry; tokens/passwords/M-Pesa codes never do.
- Money math in integer cents; allocation never exceeds payment remainder or invoice balance.
- Composite school FKs + per-tenant uniques backstop everything at the schema level
  (`tests/tenancy/db-isolation.test.ts` proves it against MySQL).

## Known gaps (post-migration decisions — see BUILD_REPORT.md)

- **Completion: ~87% of the full MVP definition** (weighted phase-gate
  score; 100% of this package's scoped deliverable — service layer,
  adapter, 13 screens, suites, docs). The remaining 13% is app-repo
  integration (Next.js scaffold + route files), the MySQL-run tenancy
  attack suite, the live M-Pesa sandbox cycle and Phase 10 hardening.
  Breakdown table: BUILD_REPORT.md "Completion status vs the MVP plan".
- Schema gaps 1–4 are CLOSED by `prisma/migrations/20261207120000_gap_closures`
  (admissions columns + `CONVERTED`, `FeeStructure` unique, active-only
  assignment unique, session note + validity columns, `TenantContext.staffId`).
- Class-assignment refinement of `attendance.sessions.take` /
  `assessment.records.record` (own-class scoping) is app-layer, post-MVP.
- Revoked memberships with globally unique emails cannot re-onboard — product
  decision needed (gap 6).
- Sessions (Auth.js) and domain verification jobs live in the app repo.
