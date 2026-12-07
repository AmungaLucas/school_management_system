# SchoolManSys — MVP Code Package

Multi-tenant school management SaaS for Kenya (CBE curriculum). A **runnable
Next.js 15 App Router app**: tenancy core, 9 feature modules, the Prisma
adapter, 13 server-rendered screens on 8 API route groups, Auth.js
(Credentials + scrypt) with tenant-aware middleware, and an env-driven
Safaricom Daraja (M-Pesa) driver — **202 passing tests (15 suites)**.
Verified here: `next build` compiles 23 routes, `next start`
boots with the boot check green (health 200, unauthenticated API 401
envelope, Auth.js providers 200, page redirect 307).

## Layout

```
prisma/            schema.prisma (47 models), rbac-catalog.json, seed.ts,
                   migrations/20261207120000_gap_closures (MySQL migration)
src/lib/tenancy/   errors.ts, tenant-context.ts (AsyncLocalStorage), guard.ts
src/lib/           prisma.ts (singleton), api.ts (runTenantRoute/runPlatformRoute),
                   tenant-from-request.ts (subdomain > header > dev query)
src/modules/       learners, attendance, assessment, school-structure,
                   fees, billing, admissions, identity, platform
src/ui/            kit.tsx (pure components), styles.css (design system)
src/app/           13 screens (page.tsx + screen.tsx) + landing + 8 API
                   route groups (learners, attendance, finance, admissions,
                   identity, platform, auth, health)
src/auth.ts        Auth.js v5 (Credentials → scrypt verifyPassword); edge-safe
                   slice in src/auth.config.ts; src/middleware.ts guards
src/adapters/      prisma-adapter.ts (167 port methods), with-tenant.ts, route-handlers.md
tests/unit/        12 suites, node:test, in-memory mocks (no DB needed)
tests/ui/          2 suites rendering every screen with renderToString (react 19)
tests/rbac/        catalog invariants (vitest)
tests/tenancy/     DB-level isolation gate (vitest, needs MySQL)
.github/workflows/ci.yml   CI skeleton: unit + prisma validate (MySQL gate job documented)
docker-compose.yml mysql 8 + redis 7 for local dev
assets/            check_rbac_catalog.py, run-unit-tests.sh, PDF generator
MVP_Definition_and_Build_Plan.pdf   the plan this code implements
BUILD_REPORT.md    team-lead build report (waves, verification, completion)
package.json       next 15, next-auth beta, prisma 5.22, react 19, esbuild, tsx
```

## Quick start

1. `npm install`
2. `docker compose up -d` (MySQL 8 + Redis; or point `DATABASE_URL` elsewhere)
3. `cp .env.example .env` — set `DATABASE_URL`, `AUTH_SECRET`,
   `PLATFORM_ADMIN_EMAIL`/`PLATFORM_ADMIN_PASSWORD` (optional `SEED_DEMO=1`)
4. `npx prisma migrate dev && npx prisma db seed`
5. `npm run dev` → http://localhost:3000 (sign in with the seeded platform
   admin or a demo-school owner)
6. Tests (no DB): `npm test` — 15 suites (202 tests), including the
   Daraja (M-Pesa) driver suite with a stubbed network, renderToString
   smoke tests for every screen, the with-tenant glue suite and a
   transform check of all 29 TSX files.
7. `tests/tenancy` (DB isolation gate): `npx vitest run tests/tenancy`
   against the composed MySQL, after migrate + seed.
8. Compiler note: services import with explicit `.ts` extensions. Next's
   bundlers and tsx/vitest resolve them natively; plain `tsc` needs
   `allowImportingTsExtensions` (already set in tsconfig.json).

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

- **Completion: ~92% of the full MVP definition** (weighted phase-gate
  score, up from 87% pre-scaffold; 100% of this package's scoped
  deliverable — service layer, adapter, 13 screens, suites, docs, and a
  runnable Next.js app). The remaining 8%: the MySQL-run tenancy attack
  suite (needs `docker compose up` + migrate), the M-Pesa callback leg on
  a deployed public HTTPS URL (the Daraja driver itself is live-verified:
  OAuth, STK push and STK query all succeeded on the sandbox on
  2026-12-07), the lint pipeline + Docker image + full CI MySQL job, and
  Phase 10 hardening (continuous by design).
  Breakdown table: BUILD_REPORT.md "Completion status vs the MVP plan".
- Schema gaps 1–4 are CLOSED by `prisma/migrations/20261207120000_gap_closures`
  (admissions columns + `CONVERTED`, `FeeStructure` unique, active-only
  assignment unique, session note + validity columns, `TenantContext.staffId`).
- Class-assignment refinement of `attendance.sessions.take` /
  `assessment.records.record` (own-class scoping) is app-layer, post-MVP.
- Revoked memberships with globally unique emails cannot re-onboard — product
  decision needed (gap 6).
- Sessions (Auth.js) and domain verification jobs live in the app repo.
