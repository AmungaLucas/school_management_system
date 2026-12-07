/**
 * SchoolManSys - end-to-end integration scenario (team-lead integration gate).
 *
 * Runs the REAL services of five modules over one in-memory store:
 *   platform.provisionTenant → identity.inviteMember → identity.acceptInvitation
 *   → resolveTenantContext (identity-created staff becomes the actor)
 *   → learners.registerLearner → fees structure + assignment + charges
 *   → billing.generateInvoice (charges via the fees seam) → issue → M-Pesa
 *   payment → confirm → allocate → receipt.
 * Plus the tenancy backstop: a rival tenant is blocked from reading the learner.
 *
 * Run: bash /home/z/my-project/scripts/run-unit-tests.sh (suite: integration-scenario)
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { provisionTenant } from "../../src/modules/platform/service.ts";
import { resolvePlatformContext } from "../../src/modules/platform/context.ts";
import { inviteMember, acceptInvitation } from "../../src/modules/identity/service.ts";
import { resolveTenantContext, type TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import { CrossTenantAccessError } from "../../src/lib/tenancy/errors.ts";
import { registerLearner, getLearner } from "../../src/modules/learners/service.ts";
import {
  createFeeCategory, createFeeStructure, addStructureItem,
  assignFeeToLearner, computeLearnerTermCharges,
} from "../../src/modules/fees/service.ts";
import {
  generateInvoice, issueInvoice, recordPayment, confirmPayment,
  allocatePayment, issueReceipt,
} from "../../src/modules/billing/service.ts";

// ── Shared in-memory store ───────────────────────────────────────────────────
let n = 0;
const id = (p: string) => `${p}_${String(++n).padStart(3, "0")}`;
const S: Record<string, any[]> = {
  tenants: [], domains: [], schools: [], campuses: [], subscriptions: [],
  users: [], credentials: [], invitations: [], memberships: [], membershipRoles: [],
  learners: [], enrolments: [], guardians: [], guardianLinks: [], identifiers: [],
  feeCategories: [], feeStructures: [], feeItems: [], feeAssignments: [],
  invoices: [], invoiceItems: [], payments: [], allocations: [], receipts: [],
  audit: [],
};

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const ALL_CODES = new Set([
  "platform.console.access", "platform.tenants.view", "platform.tenants.manage",
  "identity.users.view", "identity.memberships.view", "identity.memberships.manage",
  "identity.roles.view", "identity.roles.manage", "identity.invitations.manage", "identity.audit.view",
  "school.settings.view", "school.years.manage", "school.classes.manage",
  "school.learningareas.manage", "school.timetable.manage", "school.staff.manage",
  "learners.view", "learners.create", "learners.update", "learners.archive",
  "admissions.enquiries.view", "admissions.enquiries.manage",
  "admissions.applications.view", "admissions.applications.create",
  "admissions.applications.decide", "admissions.applications.convert",
  "attendance.sessions.view", "attendance.sessions.take", "attendance.records.update", "attendance.reports.view",
  "assessment.periods.manage", "assessment.records.view", "assessment.records.record", "assessment.reports.view",
  "finance.fees.manage", "finance.invoices.view", "finance.invoices.issue",
  "finance.payments.view", "finance.payments.record", "finance.payments.allocate",
  "finance.receipts.view", "finance.receipts.issue",
]);

// ── Module ports (only the methods the scenario invokes) ─────────────────────
const platformDb: any = {
  async findPlatformUser(userId: string) {
    return userId === "plat_admin"
      ? { id: "plat_admin", isPlatformAdmin: true, status: "ACTIVE" }
      : null;
  },
  async findTenantBySlug(slug: string) { return S.tenants.find((t) => t.slug === slug) ?? null; },
  async findTenantByDomain(domain: string) { return S.domains.find((d) => d.domain === domain) ?? null; },
  async provisionTenantData(p: any) {
    const tenant = { id: id("tnt"), ...p.tenant, provisionedAt: null, createdAt: new Date(), updatedAt: new Date() };
    S.tenants.push(tenant);
    const domain = { id: id("dom"), tenantId: tenant.id, ...p.domain, createdAt: new Date() };
    S.domains.push(domain);
    const school = { id: id("sch"), tenantId: tenant.id, ...p.school, createdAt: new Date(), updatedAt: new Date() };
    S.schools.push(school);
    const campus = { id: id("cmp"), tenantId: tenant.id, schoolId: school.id, ...p.campus, createdAt: new Date() };
    S.campuses.push(campus);
    const subscription = { id: id("sub"), tenantId: tenant.id, ...p.subscription, createdAt: new Date() };
    S.subscriptions.push(subscription);
    tenant.status = "ACTIVE"; tenant.provisionedAt = new Date();
    return { tenant, domain, school, campus, subscription };
  },
  async writePlatformAudit(e: any) { S.audit.push(e); },
};

const identityDb: any = {
  async findPendingInvitationByEmail(tenantId: string, email: string, type?: string) {
    return S.invitations.find((i) => i.tenantId === tenantId && i.email === email && i.status === "PENDING" && (!type || i.type === type)) ?? null;
  },
  async createInvitation(d: any) {
    const row = { id: id("inv"), acceptedAt: null, revokedAt: null, createdAt: new Date(), invitedByUserId: null, schoolId: null, roleId: null, ...d };
    S.invitations.push(row); return row;
  },
  async findInvitationByTokenHash(h: string) { return S.invitations.find((i) => i.tokenHash === h) ?? null; },
  async markInvitationAccepted(i: string, at: Date) { const r = S.invitations.find((x) => x.id === i); if (r) { r.status = "ACCEPTED"; r.acceptedAt = at; } },
  async findUserByEmail(e: string) { return S.users.find((u) => u.email === e) ?? null; },
  async createUser(d: any) { const u = { id: id("usr"), isPlatformAdmin: false, emailVerifiedAt: null, createdAt: new Date(), ...d }; S.users.push(u); return u; },
  async upsertCredential(userId: string, passwordHash: string) {
    const c = S.credentials.find((x) => x.userId === userId);
    if (c) c.passwordHash = passwordHash; else S.credentials.push({ id: id("cred"), userId, passwordHash, createdAt: new Date() });
  },
  async findMembershipByUserAndTenant(userId: string, tenantId: string) {
    return S.memberships.find((m) => m.userId === userId && m.tenantId === tenantId) ?? null;
  },
  async createMembership(d: any) { const m = { id: id("mem"), suspendedAt: null, terminatedAt: null, invitedAt: new Date(), ...d }; S.memberships.push(m); return m; },
  async createMembershipRole(membershipId: string, roleId: string) { S.membershipRoles.push({ id: id("mr"), membershipId, roleId }); },
  async writeAudit(e: any) { S.audit.push(e); },
};

// Pre-seeded owner (the actor who invites staff before any membership exists).
const OWNER_ID = id("usr");
S.users.push({ id: OWNER_ID, email: "owner@kilimani.sc.ke", fullName: "School Owner", isPlatformAdmin: false, status: "ACTIVE", emailVerifiedAt: new Date(), createdAt: new Date() });

const learnersDb: any = {
  async findClassGroup(tenantId: string, classGroupId: string) {
    const cg = S.classes?.find?.((c: any) => c.id === classGroupId);
    return cg && cg.tenantId === tenantId ? { id: cg.id, academicYearId: cg.academicYearId, name: cg.name } : null;
  },
  async findLearnerByAdmission(tenantId: string, adm: string) { return S.learners.find((l) => l.tenantId === tenantId && l.admissionNumber === adm) ?? null; },
  async countLearners(tenantId: string) { return S.learners.filter((l) => l.tenantId === tenantId).length; },
  async createLearner(d: any) { const l = { id: id("lrn"), createdAt: new Date(), ...d }; S.learners.push(l); return l; },
  async createEnrolment(d: any) { const e = { id: id("enr"), ...d }; S.enrolments.push(e); return e; },
  async createIdentifier(d: any) { S.identifiers.push(d); },
  async findGuardian(tenantId: string, gid: string) { return S.guardians.find((g) => g.tenantId === tenantId && g.id === gid) ?? null; },
  async createGuardian(d: any) { const g = { id: id("grd"), ...d }; S.guardians.push(g); return g; },
  async createGuardianLink(d: any) { S.guardianLinks.push(d); },
  async findLearnerById(i: string) { return S.learners.find((l) => l.id === i) ?? null; },
  async writeAudit(e: any) { S.audit.push(e); },
};

const feesDb: any = {
  async findTerm(tenantId: string, termId: string) { const t = S.terms?.find((x: any) => x.id === termId); return t && t.tenantId === tenantId ? t : null; },
  async findClassGroup(tenantId: string, classGroupId: string) { return learnersDb.findClassGroup(tenantId, classGroupId); },
  async findLearnerById(i: string) { return S.learners.find((l) => l.id === i) ?? null; },
  async findFeeCategoryByCode(tenantId: string, code: string) { return S.feeCategories.find((c) => c.tenantId === tenantId && c.code === code) ?? null; },
  async findStructureByName(tenantId: string, termId: string, classGroupId: string, name: string) {
    return S.feeStructures.find((s) => s.tenantId === tenantId && s.termId === termId && s.classGroupId === classGroupId && s.name === name) ?? null;
  },
  async findStructureById(i: string) { return S.feeStructures.find((s) => s.id === i) ?? null; },
  async listItemsForStructure(tenantId: string, sid: string) { return S.feeItems.filter((i) => i.tenantId === tenantId && i.feeStructureId === sid); },
  async listAssignmentsForLearner(tenantId: string, learnerId: string, status?: string) {
    return S.feeAssignments.filter((a) => a.tenantId === tenantId && a.learnerId === learnerId && (!status || a.status === status));
  },
  async createFeeCategory(d: any) { const r = { id: id("fc"), ...d }; S.feeCategories.push(r); return r; },
  async createFeeStructure(d: any) { const r = { id: id("fs"), ...d }; S.feeStructures.push(r); return r; },
  async createStructureItem(d: any) { const r = { id: id("fi"), ...d }; S.feeItems.push(r); return r; },
  async updateStructureTotal(sid: string, total: number) { const s = S.feeStructures.find((x) => x.id === sid); if (s) s.totalAmount = total; },
  async createFeeAssignment(d: any) { const r = { id: id("fa"), assignedAt: new Date(), ...d }; S.feeAssignments.push(r); return r; },
  async writeAudit(e: any) { S.audit.push(e); },
};

// Billing port — listChargeLines is THE fees→billing seam: it delegates to the
// real fees service, exactly as the Prisma adapter will against real tables.
const billingDb: any = {
  async findLearnerById(i: string) { return S.learners.find((l) => l.id === i) ?? null; },
  async findTermById(i: string) { return S.terms?.find((x: any) => x.id === i) ?? null; },
  async listChargeLines(tenantId: string, learnerId: string, termId: string) {
    void tenantId;
    const charges = await computeLearnerTermCharges(adminCtx(), feesDb, { learnerId, termId });
    // fees ChargeLine {description, amount} → billing ChargeLine {description, quantity, unitAmount}
    return charges.lines.map((l) => ({ description: l.description, quantity: 1, unitAmount: l.amount }));
  },
  async findInvoiceByNumber(tenantId: string, num: string) { return S.invoices.find((i) => i.tenantId === tenantId && i.invoiceNumber === num) ?? null; },
  async countInvoices(tenantId: string) { return S.invoices.filter((i) => i.tenantId === tenantId).length; },
  async createInvoice(d: any) { const r = { id: id("inv"), createdAt: new Date(), updatedAt: new Date(), ...d }; S.invoices.push(r); return r; },
  async createInvoiceItems(items: any[]) { const rows = items.map((d) => ({ id: id("ini"), ...d })); S.invoiceItems.push(...rows); return rows; },
  async updateInvoiceStatusAndPaid(i: string, amountPaid: number, status: string) { const r = S.invoices.find((x) => x.id === i); if (r) { r.amountPaid = amountPaid; r.status = status; } },
  async findInvoiceById(i: string) { return S.invoices.find((x) => x.id === i) ?? null; },
  async findPaymentById(i: string) { return S.payments.find((p) => p.id === i) ?? null; },
  async countPayments(tenantId: string) { return S.payments.filter((p) => p.tenantId === tenantId).length; },
  async createPayment(d: any) { const r = { id: id("pay"), createdAt: new Date(), ...d }; S.payments.push(r); return r; },
  async updatePaymentStatus(i: string, status: string) { const r = S.payments.find((p) => p.id === i); if (r) r.status = status; },
  async listAllocationsForPayment(pid: string) { return S.allocations.filter((a) => a.paymentId === pid); },
  async createAllocation(d: any) { const r = { id: id("alc"), ...d }; S.allocations.push(r); return r; },
  async countAllocationsForInvoice(i: string) { return S.allocations.filter((a) => a.invoiceId === i).length; },
  async findReceiptByPaymentId(pid: string) { return S.receipts.find((r) => r.paymentId === pid) ?? null; },
  async findReceiptByNumber(tenantId: string, num: string) { return S.receipts.find((r) => r.tenantId === tenantId && r.receiptNumber === num) ?? null; },
  async countReceipts(tenantId: string) { return S.receipts.filter((r) => r.tenantId === tenantId).length; },
  async createReceipt(d: any) { const r = { id: id("rec"), issuedAt: new Date(), ...d }; S.receipts.push(r); return r; },
  async writeAudit(e: any) { S.audit.push(e); },
};

// ── Contexts ─────────────────────────────────────────────────────────────────
const tenantReader = {
  async findTenant(tenantId: string) { return S.tenants.find((t) => t.id === tenantId) ?? null; },
  async findActiveSchool(tenantId: string) { return S.schools.find((s) => s.tenantId === tenantId) ?? null; },
  async findMembership(userId: string, tenantId: string) { return S.memberships.find((m) => m.userId === userId && m.tenantId === tenantId) ?? null; },
  async listRoleCodes() { return ["SCHOOL_OWNER"]; },
  async listPermissionCodes() { return [...ALL_CODES]; },
};

let _ownerCtx: TenantContext | null = null;
let _staffCtx: TenantContext | null = null;
function adminCtx(): TenantContext { return _staffCtx ?? _ownerCtx!; }

test("scenario: provision → invite → accept → register → fees → invoice → payment → receipt", async () => {
  // 1. PLATFORM — platform admin provisions the school group.
  const pctx = await resolvePlatformContext(platformDb, { userId: "plat_admin" });
  const prov = await provisionTenant(pctx, platformDb, {
    tenantName: "Kilimani Education Group", slug: "kilimani-group", domain: "kilimani.schoolman.sys",
    schoolName: "Kilimani Primary", county: "Nairobi", town: "Nairobi",
    campusName: "Main Campus", campusCode: "MAIN", plan: "PILOT",
  });
  const tenantId = prov.tenant.id;
  const schoolId = prov.school.id;
  assert.equal(prov.tenant.status, "ACTIVE");
  assert.equal(prov.subscription.status, "TRIALING");
  assert.equal(prov.campus.code, "MAIN");

  // Owner membership is seeded directly (bootstrap).
  S.memberships.push({ id: id("mem"), userId: OWNER_ID, tenantId, schoolId, status: "ACTIVE", invitedAt: new Date(), activatedAt: new Date(), suspendedAt: null, terminatedAt: null });
  _ownerCtx = await resolveTenantContext(tenantReader, { userId: OWNER_ID, tenantId, ipAddress: "10.0.0.1" });
  assert.ok(_ownerCtx.permissions.has("identity.invitations.manage"));

  // 2. IDENTITY — owner invites a staff admin; the raw token exists once.
  const invite = await inviteMember(_ownerCtx, identityDb, { type: "STAFF", email: "admin@kilimani.sc.ke", expiresInDays: 7 });
  assert.ok(invite.token.length >= 20);
  const stored = S.invitations.find((i) => i.id === invite.id)!;
  assert.equal(stored.tokenHash, sha256(invite.token));
  assert.ok(!JSON.stringify(S.audit).includes(invite.token), "raw token must never reach audit");

  const accepted = await acceptInvitation(identityDb, { token: invite.token, fullName: "Jane Admin", password: "S3cure!pass" });
  assert.equal(accepted.membership.status, "ACTIVE");
  assert.equal(accepted.user.created, true);
  const cred = S.credentials.find((c) => c.userId === accepted.user.id)!;
  assert.match(cred.passwordHash, /^scrypt:[0-9a-f]+:[0-9a-f]+$/);

  // 3. TENANCY — the identity-created staff user becomes the acting context.
  _staffCtx = await resolveTenantContext(tenantReader, { userId: accepted.user.id, tenantId, userAgent: "scenario" });
  assert.equal(_staffCtx.schoolId, schoolId);
  assert.equal(_staffCtx.membershipId, accepted.membership.id);

  // 4. LEARNERS — staff registers a learner with an inline guardian.
  const cls = { id: id("cls"), tenantId, schoolId, academicYearId: id("ayr"), name: "Grade 4 - Blue" };
  (S as any).classes = [cls];
  S.terms = [{ id: cls.academicYearId + "-T1", tenantId, schoolId, code: "2026-T1", name: "Term 1", startDate: new Date("2026-01-06"), endDate: new Date("2026-04-04") }];
  const termId = (S.terms as any[])[0].id;

  const learner = await registerLearner(_staffCtx, learnersDb, {
    firstName: "Amina", lastName: "Otieno", dateOfBirth: "2016-03-14", gender: "FEMALE",
    classGroupId: cls.id,
    guardians: [{ firstName: "Grace", lastName: "Otieno", phoneNumber: "0712 345 678", relationship: "MOTHER", isPrimaryContact: true, accessLevel: "FULL" }],
  });
  const learnerId = String(learner.id);
  assert.match(String(learner.admissionNumber), /^ADM\/2026\/0001$/);
  assert.equal(S.enrolments[0].classGroupId, cls.id);

  // 5. FEES — category → structure (two items) → assignment → charges.
  await createFeeCategory(_staffCtx, feesDb, { name: "Tuition", code: "TUITION" });
  const structure = await createFeeStructure(_staffCtx, feesDb, { name: "Grade 4 Term 1 Fees", termId, classGroupId: cls.id });
  await addStructureItem(_staffCtx, feesDb, structure.id, { name: "Tuition", amount: 12000.5, sortOrder: 1 });
  await addStructureItem(_staffCtx, feesDb, structure.id, { name: "Activity fee", amount: 3000.25, sortOrder: 2 });
  await assignFeeToLearner(_staffCtx, feesDb, { learnerId, feeStructureId: structure.id, startDate: "2026-01-12" });
  const charges = await computeLearnerTermCharges(_staffCtx, feesDb, { learnerId, termId });
  assert.equal(charges.lines.length, 2);
  assert.equal(charges.total, 15000.75);

  // 6. BILLING — invoice generated FROM the fees seam, paid by M-Pesa, receipted.
  const invoice = await generateInvoice(_staffCtx, billingDb, { learnerId, termId });
  assert.match(String(invoice.invoiceNumber), /^INV\/2026\/0001$/);
  assert.equal(invoice.totalAmount, 15000.75);
  assert.equal(invoice.status, "DRAFT");
  assert.equal(S.invoiceItems.length, 2);
  const issued = await issueInvoice(_staffCtx, billingDb, String(invoice.id));
  assert.equal(issued.status, "ISSUED");

  const payment = await recordPayment(_staffCtx, billingDb, {
    learnerId, amount: 15000.75, method: "MPESA", mpesaCode: "SBK4QR7XYZ1", payerName: "Grace Otieno",
  });
  assert.equal(payment.status, "PENDING");
  assert.match(String(payment.reference), /^PAY\/2026\/0001$/);
  const confirmed = await confirmPayment(_staffCtx, billingDb, String(payment.id));
  assert.equal(confirmed.status, "CONFIRMED");

  await allocatePayment(_staffCtx, billingDb, { paymentId: String(payment.id), lines: [{ invoiceId: String(invoice.id), amount: 15000.75 }] });
  assert.equal(S.invoices.find((i) => i.id === invoice.id)!.status, "PAID");
  assert.equal(S.invoices.find((i) => i.id === invoice.id)!.amountPaid, 15000.75);
  assert.equal(S.allocations.length, 1);

  const receipt = await issueReceipt(_staffCtx, billingDb, { paymentId: String(payment.id) });
  assert.match(String(receipt.receiptNumber), /^REC\/2026\/0001$/);

  // 7. AUDIT — one trail across five modules, tenant-scoped, no secrets.
  const actions = new Set(S.audit.map((a) => a.action));
  for (const expected of [
    "platform.tenant_provisioned", "identity.invitation_created", "identity.invitation_accepted",
    "learner.registered", "finance.invoice_generated", "finance.payment_recorded",
    "finance.payment_confirmed", "finance.payment_allocated", "finance.receipt_issued",
  ]) {
    assert.ok(actions.has(expected), `missing audit action ${expected}`);
  }
  // Decision: M-Pesa receipt codes are business references (printed on the
  // payer's receipt), not secrets — billing audits carry them by design for
  // reconciliation. Credentials are different: passwords must never appear.
  assert.ok(!JSON.stringify(S.audit).includes("S3cure!pass"), "plaintext passwords must never reach audit");

  // 8. TENANCY BACKSTOP — a rival tenant cannot read the learner.
  const rival = { userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival", membershipId: "mem_rival", membershipStatus: "ACTIVE", roleCodes: ["SCHOOL_ADMIN"], permissions: new Set(["learners.view"]), ipAddress: "10.9.9.9" };
  await assert.rejects(() => getLearner(rival as unknown as TenantContext, learnersDb, learnerId), CrossTenantAccessError);
});
