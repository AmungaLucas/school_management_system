# Billing Module — API & Screen Contract

MVP vertical slice 5 (finance). Source of truth for route handlers, screens
and tests. Permission codes come from `prisma/rbac-catalog.json`; error codes
from `src/lib/tenancy/errors.ts`. Every route below is wrapped in the tenant
context middleware described at the bottom — services never accept a
client-supplied `tenantId`. All amounts are KES with at most 2 decimal
places; the service does ALL arithmetic in integer cents internally.

## Error envelope (all routes)

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "Validation failed",
             "fieldErrors": [ { "field": "mpesaCode", "message": "Enter the M-Pesa receipt code for MPESA payments" } ] } }
```

Codes: `UNAUTHENTICATED` 401 · `PERMISSION_DENIED` 403 · `CROSS_TENANT_BLOCKED` 403 ·
`MEMBERSHIP_INACTIVE` 403 · `TENANT_SUSPENDED` 403 · `NO_MEMBERSHIP` 403 ·
`NOT_FOUND` 404 · `CONFLICT` 409 · `VALIDATION_FAILED` 422 · `INTERNAL` 500.

---

## 1. Generate invoice

`POST /api/finance/invoices/generate` — permission `finance.invoices.issue`

```json
{
  "learnerId": "lrn_84cuid",
  "termId": "trm_2026t1",
  "dueDate": "2030-01-31",
  "note": "Term 1 fees",
  "invoiceNumber": "INV-2026-077"
}
```

Rules:
- `dueDate` optional ISO date `YYYY-MM-DD`, must be today (UTC) or later → else
  `VALIDATION_FAILED`. When omitted it defaults to the term's end date
  (`AcademicTerm.endDate`).
- `note` is stored in `Invoice.notes` (`notes` is accepted as the canonical
  field name too). `invoiceNumber` optional — when supplied and already used
  in this tenant → `CONFLICT`; when omitted the service generates
  `INV/<year>/<seq>` (count-based, clash-retried, per-tenant uniqueness backed
  by `@@unique([tenantId, invoiceNumber])`).
- Charge lines are resolved **inside the service** from the fees data through
  the `db.listChargeLines(tenantId, learnerId, termId)` port method (see §8).
  `unitAmount × quantity` is computed in integer cents; an empty line set →
  `CONFLICT` ("no charges").
- Unknown learner/term → `NOT_FOUND`; a learner or term of another tenant →
  `CROSS_TENANT_BLOCKED`.

`201` response: the invoice snapshot with status `DRAFT`, `totalAmount`,
`amountPaid: 0` and the created `items[]` (description, quantity, unitAmount,
lineTotal).

## 2. Issue invoice

`POST /api/finance/invoices/:id/issue` — permission `finance.invoices.issue`

Moves `DRAFT → ISSUED` only (`CONFLICT` otherwise) and audits
`finance.invoice_issued`. `200` response: invoice snapshot with `status: "ISSUED"`.

## 3. Cancel invoice

`POST /api/finance/invoices/:id/cancel` — permission `finance.invoices.issue`

Allowed only for a `DRAFT` invoice, or an `ISSUED` invoice with **zero**
allocations (and `amountPaid == 0`). `PARTIALLY_PAID` / `PAID` / `OVERDUE` /
already-`CANCELLED` → `CONFLICT`. Audits `finance.invoice_cancelled`.

## 4. Record payment

`POST /api/finance/payments` — permission `finance.payments.record`

M-Pesa example:

```json
{
  "learnerId": "lrn_84cuid",
  "amount": 15000.75,
  "method": "MPESA",
  "mpesaCode": "SBK4QR7XYZ1",
  "paidAt": "2026-12-07T09:30:00Z",
  "payerPhone": "0712 345 678",
  "reference": "RCP-MANUAL-0042"
}
```

Cash example: `{ "learnerId": "lrn_84cuid", "amount": 5000, "method": "CASH" }`.

Rules:
- `amount` ≥ 0, at most 2 decimal places (`Math.round(x*100)/100 === x`) →
  else `VALIDATION_FAILED`.
- `method` ∈ `MPESA | BANK_TRANSFER | CASH | CHEQUE | OTHER`.
- `mpesaCode` (pattern `^[A-Z0-9]{8,15}$`, e.g. the Safaricom receipt code) is
  **required exactly when** `method === "MPESA"`. A code submitted with any
  other method is rejected, not silently dropped (strict money rule).
- `paidAt` optional ISO date-time (defaults to now); `reference` optional —
  when supplied and taken in this tenant → `CONFLICT`, otherwise generated as
  `PAY/<year>/<seq>` (uniqueness backed by `@@unique([tenantId, reference])`).
- `payerName` defaults to the learner's full name; `payerPhone` is mirrored to
  `mpesaPhoneNumber` for M-Pesa payments. `mpesaCode` is stored as
  `Payment.mpesaReceiptNumber` (uniqueness per tenant).
- Creates the payment with `status: PENDING`; only `confirmPayment` (§5) or an
  M-Pesa callback integration moves it to `CONFIRMED`.

`201` response: payment snapshot (`reference`, `status: "PENDING"`, `amount`, `method`).

## 5. Confirm payment

`POST /api/finance/payments/:id/confirm` — permission `finance.payments.record`

`PENDING → CONFIRMED` only. An `MPESA` payment without a stored
`mpesaReceiptNumber` cannot be confirmed (`CONFLICT`). Double confirm →
`CONFLICT`. Audits `finance.payment_confirmed`.

## 6. Allocate payment

`POST /api/finance/payments/:id/allocate` — permission `finance.payments.allocate`

```json
{
  "paymentId": "pay_123cuid",
  "lines": [
    { "invoiceId": "inv_aaa", "amount": 6000.05 },
    { "invoiceId": "inv_bbb", "amount": 4000.05 }
  ]
}
```

Rules:
- 1–20 lines, no duplicate `invoiceId` within the request → else
  `VALIDATION_FAILED` (field `lines[i].invoiceId` / `lines`).
- Target invoices must belong to the context tenant (`CROSS_TENANT_BLOCKED`
  otherwise) and be `ISSUED` or `PARTIALLY_PAID`.
- The request is verified in full before any write: a violated invariant
  leaves zero allocation rows and untouched balances.

> **Allocation invariants (verbatim)**
>
> 1. The payment must be CONFIRMED - never allocate PENDING/FAILED/REVERSED
>    money.
> 2. Each line amount ≤ the invoice's outstanding balance
>    (totalAmount - amountPaid); the invoice must be ISSUED or
>    PARTIALLY_PAID, belong to the context tenant, and not already be
>    allocated by this payment (@@unique([paymentId, invoiceId])).
> 3. The running sum of lines ≤ the payment's unallocated remainder
>    (amount minus what is already allocated to other invoices).
>
> Every violation throws `CONFLICT` naming the constraint (balance /
> remainder / status). All math runs in integer cents.

`200` response:

```json
{
  "paymentId": "pay_123cuid", "reference": "PAY/2026/0001",
  "amount": 10000.10, "allocatedNow": 10000.10, "remainingUnallocated": 0,
  "invoices": [ { "invoiceId": "inv_aaa", "invoiceNumber": "INV/2026/0001",
                  "amountAllocated": 6000.05, "amountPaid": 6000.05, "status": "PAID" } ],
  "allocations": [ { "id": "…", "invoiceId": "inv_aaa", "amount": 6000.05 } ]
}
```

Invoice statuses transition to `PAID` when the balance hits 0, else
`PARTIALLY_PAID`. Audits `finance.payment_allocated` with the lines.

## 7. Issue receipt

`POST /api/finance/receipts` — permission `finance.receipts.issue`

```json
{ "paymentId": "pay_123cuid" }
```

- Payment must be `CONFIRMED` (`CONFLICT` otherwise) and `amount > 0`.
- **Full allocation is NOT required** — a receipt documents money received.
- One receipt per payment: a second call → `CONFLICT`.
- `receiptNumber` = `REC/<year>/<seq>` per tenant (uniqueness backed by
  `@@unique([tenantId, receiptNumber])`); `issuedByUserId` comes from the
  context. Audits `finance.receipt_issued`.

`201` response: receipt snapshot (`receiptNumber`, `amount`, `issuedAt`,
payment `reference`).

## 8. Lists

| Endpoint | Permission | Filters |
| --- | --- | --- |
| `GET /api/finance/invoices` | `finance.invoices.view` | `learnerId`, `termId`, `status`, `page`, `pageSize` |
| `GET /api/finance/payments` | `finance.payments.view` | `learnerId`, `status`, `method`, `page`, `pageSize` |
| `GET /api/finance/receipts` | `finance.receipts.view` | `paymentId`, `page`, `pageSize` |

Queries are always intersected with `tenantId` from the context
(`scopedTenantWhere(ctx)`); `pageSize` capped at 100. Response:
`{ rows, total, page, pageSize }`. Read-by-id paths (issue/cancel/confirm/
allocate/receipt) call `assertSameTenant` — a foreign resource returns
`403 CROSS_TENANT_BLOCKED`, never a silent 404.

## listChargeLines seam (fees → billing)

`generateInvoice` never imports the fees module. The `BillingDb` port exposes:

```ts
listChargeLines(tenantId: string, learnerId: string, termId: string): Promise<ChargeLine[]>;
// ChargeLine = { feeStructureItemId?, description, quantity?, unitAmount }
```

The Prisma adapter implements it by joining `LearnerFeeAssignment`
(`status = ACTIVE`, tenant + learner + term) → `FeeStructure` →
`FeeStructureItem`, honouring `customAmountOverride` on the assignment as the
`unitAmount`. Billing treats the result as read-only facts; the fees module
keeps owning fee structures, categories and assignments
(`finance.fees.manage` is a separate permission, not used here).

## Audit actions

| Action | Trigger | Payload |
| --- | --- | --- |
| `finance.invoice_generated` | POST invoices/generate | after: invoice snapshot + admissionNumber + termCode + items |
| `finance.invoice_issued` | POST invoices/:id/issue | before/after status, totalAmount |
| `finance.invoice_cancelled` | POST invoices/:id/cancel | before/after status, invoiceNumber |
| `finance.payment_recorded` | POST payments | after: payment snapshot (status PENDING) |
| `finance.payment_confirmed` | POST payments/:id/confirm | before/after status, reference, amount |
| `finance.payment_allocated` | POST payments/:id/allocate | before: prior allocation total; after: lines, per-invoice results, remainingUnallocated |
| `finance.receipt_issued` | POST receipts | after: receiptNumber, payment reference, amount, issuedByUserId |

Audit rows never contain plaintext secrets or M-Pesa credentials.

## Screen contract (finance walkthroughs)

| Screen | Uses | Key elements |
| --- | --- | --- |
| Invoice run (bursar selects term → generates batch) | generateInvoice, issueInvoice | learner + term pickers, charge-line preview from listChargeLines, dueDate (≥ today), DRAFT→ISSUE button; screens render only actions the context's permission set allows |
| Payment desk (record walk-in / M-Pesa payment) | recordPayment, confirmPayment | amount (2dp), method select, M-Pesa code box shown only for MPESA, PENDING → CONFIRM flow |
| Allocation dialog (split a confirmed payment) | allocatePayment | shows payment unallocated remainder and each invoice's outstanding balance; client pre-checks, server re-validates invariants 1–3 |
| Receipt print | issueReceipt, listReceipts | REC number, payer, amount, method, print-friendly layout; blocked after first issue |

## Route-handler wiring (Next.js App Router reference)

```ts
// app/api/finance/payments/route.ts (in the app repository)
// const prismaAdapter: MembershipReader & BillingDb = buildPrismaAdapter(prisma);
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
      const payment = await recordPayment(ctx, prismaAdapter, body);
      return Response.json(payment, { status: 201 });
    } catch (err) {
      const { status, body: errorBody } = toErrorEnvelope(err);
      return Response.json(errorBody, { status });
    }
  });
}
```

The `BillingDb` / `MembershipReader` interfaces are implemented by a thin
Prisma adapter (one method per query) — the service layer stays pure and the
in-memory mock in `tests/unit/billing.test.ts` doubles as the adapter
contract.

> Import note: module files use explicit `.ts` import extensions so they run
> under plain Node type-stripping (verified in this workspace) and under
> tsx/vitest; if the app compiles with `tsc`, enable
> `allowImportingTsExtensions: true` (noEmit) or let the bundler resolve them.
