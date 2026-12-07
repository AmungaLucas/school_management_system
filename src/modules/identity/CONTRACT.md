# Identity Module — API & Screen Contract

MVP vertical slice (identity & access): staff/parent invitations, membership
lifecycle, role assignment and the audit trail reader. Source of truth for
route handlers, screens and tests. Permission codes come from
`prisma/rbac-catalog.json`; error codes from `src/lib/tenancy/errors.ts`.
Every authenticated route is wrapped in the tenant context middleware at the
bottom — services never accept a client-supplied `tenantId`.

**Scope note:** user sessions stay with Auth.js — the `UserSession` model,
login/logout and password-reset flows are OUT of scope for this module. The
identity module owns invitations, memberships, role assignment and the audit
reader only.

## Error envelope (all routes)

```json
{ "error": { "code": "CONFLICT", "message": "This invitation has expired" } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

## Permission codes

| Code | Endpoints |
| --- | --- |
| `identity.invitations.manage` | POST /api/identity/invitations · POST /api/identity/invitations/:id/revoke |
| `identity.memberships.view` | GET /api/identity/memberships |
| `identity.memberships.manage` | POST /api/identity/memberships/:id/status |
| `identity.roles.manage` | POST /api/identity/memberships/:id/roles · DELETE /api/identity/memberships/:id/roles/:roleId |
| `identity.audit.view` | GET /api/identity/audit |

`POST /api/identity/invitations/accept` runs WITHOUT a permission check: it is
a pre-auth flow keyed by a one-time token (the invitee has no session yet).

---

## 1. Create invitation

`POST /api/identity/invitations` — permission `identity.invitations.manage`

```json
{ "type": "STAFF", "email": "j.kimani@brightways.ac.ke",
  "roleId": "clr84roleTeacherId", "expiresInDays": 7 }
```

Rules:
- `type` ∈ `STAFF | PARENT`; `email` is trimmed + lowercased and must be
  RFC-ish (`local@domain.tld`, ≤ 254 chars) → else `422 VALIDATION_FAILED`.
- `roleId` optional (≤ 40 chars); the role must exist → else `404 NOT_FOUND`.
- `expiresInDays` optional integer 1–30, default **7** → else `422`.
- A PENDING invitation for the same tenant + email + type already exists →
  `409 CONFLICT` (a revoked/expired/accepted invitation does not block; a
  different type for the same email is fine).
- Token: `randomBytes(32).toString("base64url")` (43 chars). **Only
  `sha256(token)` hex is stored in `Invitation.tokenHash`** — the raw token is
  never persisted, never logged. Expiry audit payload carries email + expiry,
  no token material.

`201` response — the raw token is shown to the admin **once**:

```json
{
  "id": "inv_01H…",
  "type": "STAFF",
  "email": "j.kimani@brightways.ac.ke",
  "roleId": "clr84roleTeacherId",
  "status": "PENDING",
  "expiresAt": "2026-12-14T10:00:00.000Z",
  "token": "4fK9xQ2pLm7VbN1cZd8wE5rTgYhU3iJa0oP6sDfGhK2q"
}
```

> One-time display: render this token once with a copy button and an explicit
> warning ("This link works once and will not be shown again"). The server
> cannot recover it later — only the sha256 hash is stored. Route handlers
> MUST NOT log the response body.

## 2. Revoke invitation

`POST /api/identity/invitations/:id/revoke` — permission `identity.invitations.manage`

```json
{ "reason": "Candidate withdrew" }
```

Only `PENDING` invitations are revocable → otherwise `409 CONFLICT`. Response:
`{ "id", "email", "status": "REVOKED", "revokedAt" }`.

## 3. Accept invitation (public)

`POST /api/identity/invitations/accept` — **public, no session, no permission**.
Body:

```json
{ "token": "4fK9xQ2pLm7VbN1cZd8wE5rTgYhU3iJa0oP6sDfGhK2q",
  "fullName": "Joseph Kimani", "password": "S3curePass!23" }
```

Rules:
- Lookup by `sha256(token)`; unknown token → `404 NOT_FOUND`.
- `ACCEPTED` / `REVOKED` / expired (`expiresAt` in the past, checked at accept
  time — no background expiry job in the MVP) → `409 CONFLICT`.
- **Tenant derivation exception:** the tenant (and school) come from the
  Invitation row itself — acceptance runs before any tenant context exists.
  This is the only service that does not read tenantId from ctx.
- User find-or-create by the invitation email (`User.email` is globally
  unique): when absent, created with `fullName` from the input (fallback:
  email prefix), `status ACTIVE`, `emailVerifiedAt = now`.
- When `password` is given it is hashed immediately with node:crypto scrypt
  (16-byte salt, `scryptSync` defaults N=16384/r=8/p=1, 64-byte key) and
  stored in `UserCredential.passwordHash` as `scrypt:<saltHex>:<hashHex>`.
  Plaintext passwords are never stored or logged.
- Membership: created `ACTIVE` (activatedAt = now) with `schoolId` from the
  invitation, or an existing `INVITED`/`PENDING_ACTIVATION` membership for the
  same user + tenant is activated (mirrors `@@unique([userId, tenantId])`).
  An already-`ACTIVE` membership → `409`; `SUSPENDED`/`REVOKED`/`ARCHIVED`
  memberships are NOT resurrected by acceptance → `409` (admin action needed).
- The invitation's `roleId` (when set) is attached to the membership
  (idempotent — an existing link is not duplicated).

`200` response:

```json
{
  "invitation": { "id": "inv_01H…", "status": "ACCEPTED", "acceptedAt": "2026-12-07T10:05:00.000Z" },
  "user": { "id": "usr_01H…", "email": "j.kimani@brightways.ac.ke",
            "fullName": "Joseph Kimani", "status": "ACTIVE", "created": true },
  "membership": { "id": "mem_01H…", "tenantId": "tnt_01H…", "status": "ACTIVE",
                  "activatedAt": "2026-12-07T10:05:00.000Z" }
}
```

The response never contains the raw token again.

## 4. List memberships (staff directory)

`GET /api/identity/memberships?status=ACTIVE&page=1&pageSize=20` — permission
`identity.memberships.view`

Query intersected with `tenantId` from the context; `pageSize` capped at 100.
Response `{ rows, total, page, pageSize }` where each row carries the
membership plus its `user {id, email, fullName, status}` and `roleCodes[]`.

## 5. Set membership status

`POST /api/identity/memberships/:id/status` — permission `identity.memberships.manage`

```json
{ "status": "SUSPENDED", "reason": "Investigation ongoing" }
```

`status` ∈ `ACTIVE | SUSPENDED | REVOKED` (activate / suspend / revoke). Legal
transitions: `INVITED|PENDING_ACTIVATION|SUSPENDED → ACTIVE`,
`ACTIVE → SUSPENDED`, `SUSPENDED → ACTIVE`, `ACTIVE|SUSPENDED → REVOKED`;
anything else → `409 CONFLICT`. Timestamps: `activatedAt`, `suspendedAt`,
`terminatedAt`. Acting on **your own membershipId** → `409 CONFLICT`
"cannot manage your own membership". A foreign-tenant id → `403
CROSS_TENANT_BLOCKED`. Response: `{ id, userId, status, reason }`.

## 6. Assign role

`POST /api/identity/memberships/:id/roles` — permission `identity.roles.manage`

```json
{ "roleId": "clr84roleTeacherId" }
```

Role must exist (`404`), must be a **system role** (`isSystem=true`; custom
roles are post-MVP → `409`), and must not already be assigned
(`@@unique([membershipId, roleId])` → `409`). Response:
`{ membershipId, roleId, roleCode }`.

## 7. Remove role

`DELETE /api/identity/memberships/:id/roles/:roleId` — permission
`identity.roles.manage`

Unassigned role link → `404 NOT_FOUND`. Removing `SCHOOL_OWNER` respects the
last-owner rule below. Response:
`{ membershipId, roleId, roleCode, removed: true }`.

## 8. Audit trail

`GET /api/identity/audit?entityType=Invitation&actorUserId=…&page=1&pageSize=20`
— permission `identity.audit.view`

Tenant-scoped, ordered `createdAt` desc, filters `entityType` / `actorUserId`
/ `page` / `pageSize` (cap 100). **Reading the trail never writes audit rows.**
Response `{ rows, total, page, pageSize }` of raw `AuditLog` rows.

---

## Invitation lifecycle

`PENDING → ACCEPTED` (accept) · `PENDING → REVOKED` (revoke) · `PENDING →
EXPIRED` (expiry enforced at accept time; no cron job in the MVP). Terminal
statuses are final: a revoked or expired invitation can never be accepted, and
a new invitation for the same email + type can be issued afterwards.

## Membership lifecycle

`INVITED | PENDING_ACTIVATION → ACTIVE` (invitation acceptance or admin
activate) · `ACTIVE → SUSPENDED` · `SUSPENDED → ACTIVE` ·
`ACTIVE | SUSPENDED → REVOKED`. `ARCHIVED` is a terminal state outside the
MVP transitions. Acceptance never resurrects a `SUSPENDED`/`REVOKED`/
`ARCHIVED` membership. Known gap: a `REVOKED` membership cannot be re-activated
by any transition today — re-inviting the same person dead-ends at accept with
`CONFLICT`; needs a product decision (post-MVP).

## Last-owner protection (rule, verbatim)

> revoking/suspending a membership whose roles include SCHOOL_OWNER must check
> db.countActiveOwnerMemberships(tenantId) and refuse when it is the last one
> → ConflictError

The same rule guards `DELETE …/roles/:roleId` for `SCHOOL_OWNER`. The count
covers **ACTIVE** memberships carrying the role, so a suspended owner does not
block removing the role from another owner.

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `identity.invitation_created` | POST /invitations | after: type, email, roleId, expiresInDays, expiresAt (no token material) |
| `identity.invitation_revoked` | POST /invitations/:id/revoke | before: status/email; after: REVOKED + reason |
| `identity.invitation_accepted` | POST /invitations/accept | after: email, type, userId, membershipId, userCreated |
| `identity.membership_activated` | POST /memberships/:id/status | before/after status + reason |
| `identity.membership_suspended` | POST /memberships/:id/status | before/after status + reason |
| `identity.membership_revoked` | POST /memberships/:id/status | before/after status + reason |
| `identity.role_assigned` | POST /memberships/:id/roles | after: membershipId, roleId, roleCode, userId |
| `identity.role_removed` | DELETE /memberships/:id/roles/:roleId | before: membershipId/roleId/roleCode; after: roleCode null |

Audit rows never contain plaintext secrets: no raw tokens, no passwords.

## Screen contract

| Screen | Endpoints | Notes |
| --- | --- | --- |
| Staff directory / people list | GET /memberships (+ status action) | rows show name, email, roles, status; suspend/activate/revoke buttons only for `identity.memberships.manage` holders; self-row action disabled |
| Invite dialog (staff / parent) | POST /invitations, POST /invitations/:id/revoke | role picker from role catalog; after submit show the token once with copy + "works once" warning; pending list with revoke |
| Roles matrix (per membership) | POST + DELETE roles endpoints | chips per assigned role; add/remove only `identity.roles.manage`; system roles only in MVP |
| Audit viewer | GET /audit | filter by entity type / actor; newest first; read-only screen |

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/identity/invitations/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & IdentityDb = buildPrismaAdapter(prisma);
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
      const result = await inviteMember(ctx, prismaAdapter, body); // returns raw token once
      return Response.json(result, { status: 201 });               // never log this body
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The public accept route runs the same envelope but WITHOUT
`resolveTenantContext` (no session yet): `acceptInvitation(prismaAdapter, body)`
derives the tenant from the invitation row.

The `IdentityDb` interface is implemented by a thin Prisma adapter (one method
per query); the in-memory mock in `tests/unit/identity.test.ts` doubles as the
adapter contract. Module files use explicit `.ts` import extensions (see the
learners CONTRACT.md import note). Prisma writes that touch several tables
(user + credential + membership + role) should be wrapped in one transaction
in the adapter.
