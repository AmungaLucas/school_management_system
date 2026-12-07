/**
 * SchoolManSys - END-TO-END receipt-leg proof (M-Pesa STK push → callback →
 * CONFIRMED → receipt → allocation), run against the real MySQL and the real
 * Next.js HTTP route. The Safaricom push itself is stubbed here (the live
 * provider push is verified separately - see live-verification evidence);
 * every other hop is the production path: real service code, real Prisma
 * adapter, real HTTP callback endpoint, real database.
 *
 *   npx tsx scripts/e2e/mpesa-receipt-leg.ts
 */
import { PrismaClient } from "@prisma/client";
import { buildPrismaAdapter } from "../../src/adapters/prisma-adapter.ts";
import { resolveTenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import { initiateMpesaStkPush } from "../../src/modules/billing/mpesa-flow.ts";
import { allocatePayment } from "../../src/modules/billing/service.ts";

const prisma = new PrismaClient();
const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3100";

async function main(): Promise<void> {
  const owner = await prisma.user.findUnique({ where: { email: "owner@demo.schoolman.sys" } });
  if (!owner) throw new Error("Demo owner missing - run prisma db seed with SEED_DEMO=1");
  const membership = await prisma.schoolMembership.findFirst({ where: { userId: owner.id, status: "ACTIVE" } });
  if (!membership) throw new Error("Demo owner has no active membership");

  const adapter = buildPrismaAdapter(prisma);
  const ctx = await resolveTenantContext(adapter, {
    userId: owner.id,
    tenantId: membership.tenantId,
    ipAddress: "127.0.0.1",
    userAgent: "e2e-receipt-leg",
  });
  console.log(`ctx: tenant=${ctx.tenantId} perms=${ctx.permissions.size}`);

  const learner = await prisma.learner.findFirst({ where: { tenantId: ctx.tenantId, admissionNumber: "ADM/2026/0001" } });
  if (!learner) throw new Error("Demo learner missing");
  const invoice = await prisma.invoice.findFirst({ where: { tenantId: ctx.tenantId, invoiceNumber: "INV/2026/0001" } });
  if (!invoice) throw new Error("Demo invoice missing");

  // 1. Staff action: record PENDING payment + STK push (transport stubbed).
  const checkoutRequestId = `ws_CO_E2E_${Date.now()}`;
  const push = await initiateMpesaStkPush(
    ctx,
    adapter,
    { learnerId: learner.id, payerName: "Grace Ochieng", payerPhone: "254700111222", amount: 4000, accountReference: "SchoolManSys" },
    {
      push: async () => ({
        responseCode: "0",
        responseDescription: "Success. Request accepted for processing (e2e stub)",
        merchantRequestId: `e2e-${Date.now()}`,
        checkoutRequestId,
        customerMessage: "Enter your M-Pesa PIN",
      }),
    },
  );
  console.log(`1. STK push accepted - payment ${push.payment.reference} PENDING, checkout ${checkoutRequestId}`);

  // 2. Safaricom POSTs the result to the PUBLIC callback route (real HTTP).
  const receiptNumber = `E2E${Date.now() % 1000000}`;
  const res = await fetch(`${BASE_URL}/api/billing/mpesa/callback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      Body: {
        stkCallback: {
          MerchantRequestID: "e2e-mreq",
          CheckoutRequestID: checkoutRequestId,
          ResultCode: 0,
          ResultDesc: "The service request is processed successfully.",
          CallbackMetadata: {
            Item: [
              { Name: "Amount", Value: 4000 },
              { Name: "MpesaReceiptNumber", Value: receiptNumber },
              { Name: "PhoneNumber", Value: 254700111222 },
            ],
          },
        },
      },
    }),
  });
  const outcome = (await res.json()) as { ResultCode: number; outcome?: { outcome?: string; receipt?: { receiptNumber?: string } } };
  console.log(`2. HTTP ${res.status} callback → outcome=${outcome.outcome?.outcome} receipt=${outcome.outcome?.receipt?.receiptNumber}`);
  if (!res.ok || outcome.outcome?.outcome !== "confirmed") throw new Error("Callback did not confirm the payment");

  // 3. Database state: CONFIRMED with the receipt code + a receipt row.
  const payment = await prisma.payment.findFirst({ where: { mpesaCheckoutRequestId: checkoutRequestId } });
  if (!payment || payment.status !== "CONFIRMED") throw new Error("Payment not CONFIRMED in the database");
  if (payment.mpesaReceiptNumber !== receiptNumber) throw new Error("Receipt code not stored");
  const receipt = await prisma.receipt.findFirst({ where: { paymentId: payment.id } });
  if (!receipt) throw new Error("No receipt issued");
  console.log(`3. DB: payment ${payment.reference} CONFIRMED, receipt ${receipt.receiptNumber} issued`);

  // 4. Allocation against the term invoice (real invariants).
  const allocation = await allocatePayment(ctx, adapter, {
    paymentId: payment.id,
    lines: [{ invoiceId: invoice.id, amount: 4000 }],
  });
  console.log(`4. Allocated ${JSON.stringify(allocation)}`);
  const after = await prisma.invoice.findUnique({ where: { id: invoice.id } });
  console.log(`5. Invoice ${invoice.invoiceNumber} now ${after?.status} paid=${Number(after?.amountPaid)}/${Number(after?.totalAmount)}`);

  console.log("\nE2E RESULT: PASS — STK push → HTTP callback → CONFIRMED → receipt → allocation, all on the production path.");
}

main()
  .catch((e) => {
    console.error("E2E RESULT: FAIL", e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
