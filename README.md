# SchoolManSys — MVP Code Package

Multi-tenant school management SaaS for Kenya (CBE curriculum). A **runnable
Next.js 15 App Router app**: tenancy core, 12 feature modules (learners,
attendance, assessment, school-structure, fees, billing, admissions, identity,
platform + notifications, parent portal, exports), the Prisma adapter,
23 server-rendered screens on 16 API route groups, Auth.js (Credentials +
scrypt) with tenant-aware middleware, an env-driven Safaricom Daraja (M-Pesa)
driver **live-verified on the sandbox**, a Paystack integration
(initialize/verify/HMAC-verified webhook), branded sign-in / invite /
password-reset pages, CSV learner import, SMS notifications, term report
cards, a read-only parent portal, CSV exports & ministry templates, rate
limiting, Dockerfile + ESLint — **261 passing tests (24 suites incl. the
MySQL tenancy gate), `tsc --noEmit` clean, ESLint clean**. Verified here:
`next build` compiles 49 routes; `next start` boots with the boot check
8/8 (health 200, unauthenticated API 401 envelope, Auth.js providers 200,
page redirect 307, plus /signin, /invite, /password-reset 200 and the public
M-Pesa callback route answering with a controlled outcome); the M-Pesa
receipt leg ran **end to end on real MySQL** (push → HTTP callback →
CONFIRMED → receipt → allocation); the tenancy isolation gate passed 8/8.

## Layout

```
prisma/            schema.prisma (51 models), rbac-catalog.json, seed.ts (scrypt
                   hashing + demo cohort), migrations/20261207120000_init_full
                   (single replayable init migration, MySQL)
src/lib/tenancy/   errors.ts, tenant-context.ts (AsyncLocalStorage), guard.ts
src/lib/           prisma.ts, api.ts (runTenantRoute/runPlatformRoute/
                   runPublicRoute), tenant-from-request.ts, rate-limit.ts,
                   mpesa/daraja.ts (OAuth, STK push/query, callback parser)
src/modules/       learners (+import.ts), attendance, assessment (+report-card.ts),
                   school-structure, fees, billing (+mpesa-flow.ts, paystack.ts),
                   admissions, identity (+password-reset.ts), platform,
                   notifications (service/providers/validators), portal, exports
src/ui/            kit.tsx (pure components), styles.css (design system)
src/app/           23 screens + 25 API route files (16 groups) incl. PUBLIC
                   /api/billing/mpesa/callback and /api/billing/paystack/webhook
src/auth.ts        Auth.js v5 (Credentials → scrypt verifyPassword); edge-safe
                   slice in src/auth.config.ts (pages.signIn = /signin);
                   src/middleware.ts guards + public-route exemptions
src/adapters/      prisma-adapter.ts (196 port methods), adapter-extensions.ts,
                   with-tenant.ts, route-handlers.md
scripts/e2e/       mpesa-receipt-leg.ts — end-to-end receipt-leg proof
tests/unit/        21 suites, node:test, in-memory mocks (no DB needed)
tests/ui/          2 suites rendering every screen with renderToString (react 19)
tests/rbac/        catalog invariants (vitest)
tests/tenancy/     DB-level isolation gate (vitest) — GREEN on MySQL 2026-12-07
.github/workflows/ci.yml   CI skeleton: unit + prisma validate (MySQL gate job documented)
docker-compose.yml mysql 8 + redis 7 (+ `app` profile building the Dockerfile)
Dockerfile         multi-stage standalone app image
.eslintrc.json     ESLint (next/core-web-vitals) — exit 0
assets/            check_rbac_catalog.py, run-unit-tests.sh, PDF generator
MVP_Definition_and_Build_Plan.pdf   the plan this code implements
BUILD_REPORT.md    team-lead build report (waves, verification, completion)
package.json       next 15, next-auth beta, prisma 5.22, react 19, esbuild, tsx, eslint
```

## Quick start

1. `npm install`
2. `docker compose up -d` (MySQL 8 + Redis; or point `DATABASE_URL` elsewhere)
3. `cp .env.example .env` — set `DATABASE_URL`, `AUTH_SECRET`,
   `PLATFORM_ADMIN_EMAIL`/`PLATFORM_ADMIN_PASSWORD` (optional `SEED_DEMO=1`
   seeds a full demo school incl. a guardian login), plus the Daraja
   (`MPESA_*`) and Paystack (`PAYSTACK_*`) variables from `.env.example`
4. `npx prisma migrate deploy && npx prisma db seed`
5. `npm run dev` → http://localhost:3000 — sign in at `/signin` with the
   seeded platform admin or the demo owner; a demo guardian login exists too
6. Tests (no DB): `npm test` — 23 suites (253 tests), including the
   Daraja driver (stubbed network), billing M-Pesa/Paystack flows, password
   reset, CSV import, notifications, report cards, parent portal, exports,
   rate limiting, renderToString smoke tests for every screen and a transform
   check of all 46 TSX files.
7. DB gates: `npx prisma generate && npx tsc --noEmit` (0 errors);
   `npx vitest run tests/tenancy` (isolation gate, 8 tests) and
   `npm run lint` against the composed MySQL/app.
8. End-to-end payment proof: `npx tsx scripts/e2e/mpesa-receipt-leg.ts`
   (drives STK push → public callback route → CONFIRMED → receipt →
   allocation on the real database).
9. Compiler note: services import with explicit `.ts` extensions. Next's
   bundlers and tsx/vitest resolve them natively; plain `tsc` needs
   `allowImportingTsExtensions` (already set in tsconfig.json).

## Screens (App Router pages, server-rendered references)

Each route is `src/app/<route>/page.tsx` (thin loader over real services +
adapter ports) with a presentational component. Screens render ONLY the
actions the context's permission set allows.

| Route | Screen | Area |
| --- | --- | --- |
| `/signin` | branded sign-in (Credentials) | access |
| `/invite` | invitation acceptance (consumes the reserved /invite route) | access |
| `/password-reset` | public password reset (single-use hashed token) | access |
| `/learners` · `/learners/new` · `/learners/[id]` · `/learners/import` | list, register, biodata, CSV import (dry-run) | learners |
| `/attendance/register` | roll-call grid, corrections mode, class report | attendance |
| `/assessment/marks` · `/assessment/reports` | marks grid; term report card (printable, grading bands) | assessment |
| `/school/setup` | setup wizard steps 1–6 incl. timetable | school-structure |
| `/timetable` | week grid + add-slot form (conflict-validated) | school-structure |
| `/finance/fees/structures` · `/assignments` | fee builder; assignments + override preview | fees |
| `/finance/invoices/run` | charge preview, DRAFT→ISSUE | billing |
| `/finance/payments` | payment desk (record, confirm, allocate, receipt) | billing |
| `/notifications` | send SMS + notification ledger | notifications |
| `/admissions/desk` | enquiry log, decisions, conversion dialog | admissions |
| `/team` | staff directory, token-once invite, roles, audit viewer, password-reset links | identity |
| `/platform/tenants` | platform console: filters, provisioning wizard, lifecycle | platform |
| `/parent` · `/parent/[learnerId]` | guardian's children; read-only fees/attendance/results | parent portal |

## Public endpoints (pre-auth, by design)

- `POST /api/billing/mpesa/callback` — Safaricom STK result; tenant derived
  from the payment row by the globally-unique checkout id; idempotent;
  auto-receipt on success; FAILED on cancellation.
- `POST /api/billing/paystack/webhook` — HMAC-SHA512 signature over the raw
  body (Paystack scheme); charge.success → CONFIRMED → receipt.
- `POST /api/identity/invitations/accept`, `POST /api/identity/password-reset/accept`
  — hashed single-use tokens; rate-limited 10/min/IP (webhooks 60/min/IP).

## Deploying (Vercel)

The repo deploys to Vercel out of the box: `npm run build` runs
`prisma generate && next build` (Vercel's npm blocks Prisma's postinstall, so
the build script generates the client explicitly), and `next.config.mjs`
skips the Docker-only `standalone` output when `VERCEL` is set.

Required environment variables (Project → Settings → Environment Variables):

- `DATABASE_URL` — a reachable MySQL (managed, or your compose stack via a
  public endpoint); run `npx prisma migrate deploy` against it once before
  the first deploy
- `AUTH_SECRET` — `openssl rand -base64 32`
- `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`,
  `MPESA_PASSKEY`, `MPESA_CALLBACK_BASE=https://<your-vercel-domain>` — the
  callback URL becomes `https://<domain>/api/billing/mpesa/callback`; set it
  in the Daraja portal too
- `PAYSTACK_SECRET_KEY` (test or live)
- optional: `SMS_PROVIDER=http` + `SMS_GATEWAY_URL` (+ `SMS_GATEWAY_API_KEY`,
  `SMS_SENDER_ID`) to switch SMS from the log provider to a real gateway
- seed admin: `PLATFORM_ADMIN_EMAIL`, `PLATFORM_ADMIN_PASSWORD` are only
  needed for `prisma db seed`, not at runtime

After the first deploy, sign in at `https://<domain>/signin` with the seeded
owner, or invite staff from `/team` (they accept on `/invite`).

## Git

Published at **https://github.com/AmungaLucas/school_management_system**
(remote `origin` is set; `main` tracks it). The history:

1. Baseline — tenancy core, RBAC catalog, Prisma schema, adapter, tenancy/rbac suites
2. Schema gap closure — fee-assignment activeKey, admissions columns, migration
3. UI wave — 13 contract screens, kit, server pages, smoke tests
4. Next.js scaffold — build/boot-verified app, 8 route groups, Auth.js wired
5. Daraja (M-Pesa) driver — env-driven client + 14 tests, live-verified
6. Completion wave — MySQL tenancy gate green, M-Pesa receipt leg E2E, Paystack,
   access loop (signin/invite/reset), CSV import, notifications, report cards,
   parent portal, exports, rate limiting, Dockerfile/ESLint/tsc gate, 23 screens

Run `git log --oneline` for the exact SHAs.

## Invariants enforced everywhere

- `tenantId`/`schoolId` come only from the resolved context — never client input
  (the documented exceptions are the pre-auth flows whose authority is a hashed
  single-use token or a globally-unique payment identifier, each reading the
  tenant from its own row).
- Lists spread `scopedTenantWhere(ctx)`; by-id access runs `assertSameTenant`.
- Every state change writes an audit entry; tokens/passwords/M-Pesa codes never do.
- Money math in integer cents; allocation never exceeds payment remainder or invoice balance.
- Composite school FKs + per-tenant uniques backstop everything at the schema level
  (`tests/tenancy/db-isolation.test.ts` proves it against MySQL — 8/8 green).

## Known gaps (see BUILD_REPORT.md)

- **Completion: ~97% of the full MVP definition** (weighted phase-gate score;
  87% pre-scaffold → 92% at the audit → 97% now). Exit criteria 7/7 pass.
  The remaining 3%: production payment credentials + one real handset-confirmed
  callback on the deployed HTTPS URL, the CI-MySQL job wired in the app repo's
  CI, and Phase 10 hardening (backups, monitoring, security review —
  continuous by design).
- Notifications ship with the **log** SMS provider (`SMS_PROVIDER=log`);
  connect an SMS gateway with `SMS_PROVIDER=http` + `SMS_GATEWAY_URL`
  (Africa's-Talking-style JSON contract).
- Paystack runs on **test keys**; going live is a credential swap.
- 2FA and homework tracking stay post-MVP (roadmap).
- Sessions (Auth.js) and domain verification jobs live in the app repo.
- Class-assignment refinement of register-taking/marks (own-class scoping) and
  revoked-membership re-onboarding remain documented product decisions.
