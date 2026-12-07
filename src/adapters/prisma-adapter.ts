/**
 * SchoolManSys - Prisma adapter (the ONE Db implementation for every module).
 *
 * buildPrismaAdapter(prisma) returns a single object satisfying, structurally:
 *   MembershipReader        (src/lib/tenancy/tenant-context.ts)
 *   LearnersDb              (src/modules/learners/service.ts)
 *   AttendanceDb            (src/modules/attendance/service.ts)
 *   AssessmentDb            (src/modules/assessment/service.ts)
 *   SchoolStructureDb       (src/modules/school-structure/service.ts)
 *   FeesDb                  (src/modules/fees/service.ts)
 *   BillingDb               (src/modules/billing/service.ts)
 *   AdmissionsDbPort        (src/modules/admissions/service.ts; extends LearnersDb)
 *   IdentityDb              (src/modules/identity/service.ts)
 *   PlatformReader          (src/modules/platform/context.ts)
 *   PlatformDb              (src/modules/platform/service.ts)
 *
 * Every method is a thin, correct Prisma call whose select produces EXACTLY the
 * port's row shape. Decimal(14,2)/Decimal(7,2) columns are mapped to plain
 * numbers with Number(x) where the ports use number; Json columns are written
 * through jsonCol(); Date columns stay Date. Only tenant-scoped columns from
 * the context ever reach a query - ids arriving here have already been
 * validated and tenant-asserted by the service layer.
 *
 * TRANSACTIONAL CALL SITES (prisma.$transaction):
 *   1. provisionTenantData (PlatformDb)      - tenant + domain + school +
 *      campus + owner membership + subscription must exist together or not at
 *      all (platform provisioning is all-or-nothing by definition).
 *   2. IdentityDb last-owner protection (countActiveOwnerMemberships +
 *      updateMembershipStatus) is a read+write pair the SERVICE sequences
 *      across two port calls, so the adapter cannot wrap it; each call is
 *      individually atomic. For strict serialization, add a combined port
 *      method or wrap the service call in an interactive transaction at the
 *      route layer.
 *   3. provisionTenantData also performs the final tenant activation
 *      (PROVISIONING → ACTIVE + provisionedAt) inside the same transaction,
 *      per the port contract comment in platform/service.ts.
 *   4. setCurrentYearFlag / setCurrentTermFlag (SchoolStructureDb) - the
 *      service comment requires "clear the school's other years + set this one"
 *      to be one transaction; the port exposes the two halves as separate
 *      calls, so the second call (the flag set) performs BOTH writes inside
 *      one transaction (the preceding clear call stays as a harmless idempotent
 *      pre-clear).
 *   5. createInvoiceItems (BillingDb) - the invoice's line items insert as one
 *      atomic batch, so a generated invoice never ships with a partial item set.
 *   6. Read pairs (rows + total) in every paginated list use the array form so
 *      page contents and count are read at one instant.
 *
 * SCHEMA GAPS carried by the admissions port (documented in
 * src/modules/admissions/service.ts header; see also the report):
 *   GAP 1 - AdmissionApplication has no enquiryId/targetClassGroupId/
 *           guardianName/guardianPhone/previousSchool columns. The adapter
 *           persists the real columns only; the extension fields live in the
 *           `admission.application_created` audit payload (written by the
 *           service right after createApplication) and every read hydrates
 *           them back from that audit row. findApplicationByEnquiry queries
 *           the audit payload with Prisma's JSON path filter.
 *   GAP 2 - ApplicationStatus has no CONVERTED member. updateApplicationConversion
 *           stores the real convertedLearnerId column (one atomic UPDATE - the
 *           converted flag itself); every read mapper widens the row status to
 *           "CONVERTED" whenever convertedLearnerId is set, which is exactly
 *           the port's widened ApplicationRowStatus.
 *
 * PORT SOURCES: the identity and platform modules landed in the package while
 * this adapter was being written; their ports (IdentityDb, PlatformReader,
 * PlatformDb, ProvisionPayload/ProvisionResult) are imported from the real
 * service files below — no reconstructed interfaces remain.
 *
 * Port/schema mismatches found while implementing (reported, not patched):
 *   - GuardianRow.phoneNumber is optional-nullable on LearnersDb while
 *     Guardian.phoneNumber is a REQUIRED schema column: creating a guardian
 *     without a phone fails at this boundary (validators normalize a phone
 *     when present; the DB remains the backstop).
 *   - LearnersDb.listLearners `search` matches "<first> <last> <admission>"
 *     as one combined string in the reference mock; Prisma cannot compare
 *     concatenated columns, so the adapter uses per-field contains (OR) -
 *     equivalent for single-token searches, narrower for multi-token ones.
 *   - AdmissionDecision has no insertion-order column; listDecisionsForApplication
 *     falls back to decidedAt asc, which reorders backdated decisions
 *     (the port explicitly wants insertion order).
 *   - SchoolStructureDb.findAcademicYearByCode / findTermByCode(scope without
 *     schoolId) / findClassGroupByName / findFeeCategoryByCode /
 *     findStructureByName hit tenant-wide findFirst although the schema
 *     uniques include schoolId - correct only under the single-school-per-
 *     tenant MVP rule; multi-school tenants need the schoolId passed through.
 *   - BillingDb.listAllocationsForPayment receives no tenantId (payment ids are
 *     globally unique, so the query stays safe; noting the asymmetry).
 */
import type { PrismaClient } from "@prisma/client";
import { buildAdapterExtensions, type AdapterExtensions } from "./adapter-extensions.ts";

import type { MembershipReader } from "../lib/tenancy/tenant-context.ts";

import type {
  AuditEntry as LearnersAuditEntry,
  EnrolmentRow,
  GuardianRow,
  LearnerRow,
  LearnersDb,
} from "../modules/learners/service.ts";
import type { GuardianRelationship, LearnerIdentifierType } from "../modules/learners/validators.ts";

import type { AttendanceDb, RecordRow as AttendanceRecordRow, SessionRow } from "../modules/attendance/service.ts";
import type { AttendanceMarkStatus } from "../modules/attendance/service.ts";

import type {
  AssessmentDb,
  EnrolmentLookup,
  LearningAreaLookup,
  PeriodRow,
  RecordRow as AssessmentRecordRow,
  TermLookup,
  UpsertRecordData,
} from "../modules/assessment/service.ts";

import type {
  AcademicTermRow,
  AcademicYearRow,
  ClassGroupRow,
  EducationLevelRow,
  LearningAreaRow,
  OverlapQuery,
  SchoolStructureDb,
  TimetableSlotRow,
} from "../modules/school-structure/service.ts";

import type {
  AcademicTermRef,
  ClassGroupRef,
  FeeCategoryRow,
  FeeStructureItemRow,
  FeeStructureRow,
  FeesDb,
  LearnerFeeAssignmentRow,
} from "../modules/fees/service.ts";

import type {
  BillingDb,
  ChargeLine,
  InvoiceItemRow,
  InvoiceRow,
  LearnerRefRow,
  PaymentAllocationRow,
  PaymentRow,
  ReceiptRow,
  TermRefRow,
} from "../modules/billing/service.ts";
import type { InvoiceStatus, PaymentMethod, PaymentStatus } from "../modules/billing/validators.ts";

import type {
  AdmissionApplicationRow,
  AdmissionDecisionRow,
  AdmissionEnquiryRow,
  AdmissionsDbPort,
  ApplicationStatusUpdate,
} from "../modules/admissions/service.ts";
import type {
  ApplicationStatus,
  DecisionStatus,
  EnquirySource,
  EnquiryStatus,
} from "../modules/admissions/validators.ts";

import type {
  AuditLogRow,
  IdentityAuditEntry,
  IdentityDb,
  InvitationRow as IdentityInvitationRow,
  MembershipListRow,
  MembershipRoleRow,
  RoleRow,
  SchoolMembershipRow,
  UserRow as IdentityUserRow,
} from "../modules/identity/service.ts";
import type { InvitationTypeValue, MembershipStatusValue } from "../modules/identity/validators.ts";
import type { PlatformReader } from "../modules/platform/context.ts";
import type {
  CampusRow,
  PlatformAuditEntry,
  PlatformDb,
  ProvisionPayload,
  ProvisionResult,
  SchoolRow,
  SubscriptionRow,
  TenantDomainRow,
  TenantOverview,
  TenantRow,
  TenantStatus,
} from "../modules/platform/service.ts";

// ── Schema enum mirrors (string-literal unions of the prisma enums) ──────────
// Ports already carry most of these as unions; the mirrors exist for the few
// casts where a port widens or narrows a column type.

type LearnerStatusValue = "ACTIVE" | "GRADUATED" | "TRANSFERRED_OUT" | "WITHDRAWN" | "ARCHIVED";
type FeeAssignmentStatusValue = "ACTIVE" | "CANCELLED";
type GuardianAccessLevelValue = "FULL" | "LIMITED" | "VIEW_ONLY";

// ── Shared helpers ───────────────────────────────────────────────────────────

/** Wide audit-entry shape: every module's AuditEntry plus the platform one
 *  (AuditLog.tenantId is nullable, so platform actions pass null). */
export interface AuditLogEntry {
  tenantId?: string | null;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string;
  beforeData?: unknown;
  afterData?: unknown;
  ipAddress?: string;
  userAgent?: string;
}

/** KES rounding used by the fees/billing seams (≤ 2dp fold, as in the services). */
function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * unknown → Prisma JSON column input. undefined and null both map to "column
 * omitted" (SQL NULL - the AuditLog Json columns have no default, so the
 * visible result is identical); every other value round-trips through JSON so
 * only JSON-representable data reaches the column (audit payloads are
 * snapshots and already serialize their Dates with .toISOString()).
 * Return type is deliberately inferred any: JSON.parse is the boundary cast.
 */
function jsonCol(v: unknown) {
  if (v === undefined || v === null) return undefined;
  return JSON.parse(JSON.stringify(v));
}

function dec(v: unknown): number | null {
  return v === null || v === undefined ? null : Number(v);
}

// ── Section: MembershipReader (tenant context resolution) ────────────────────
// One membership per user+tenant (@@unique([userId, tenantId])), roles via
// MembershipRole → Role, permissions via Role.permission codes.

// ── Section: LearnersDb ──────────────────────────────────────────────────────
// Row shapes: LearnerRow / EnrolmentRow / GuardianRow (learners/service.ts).

const LEARNER_SELECT = {
  id: true, tenantId: true, schoolId: true, admissionNumber: true,
  firstName: true, middleName: true, lastName: true, dateOfBirth: true,
  gender: true, status: true, admissionDate: true, createdAt: true,
} as const;

const ENROLMENT_SELECT = {
  id: true, tenantId: true, schoolId: true, learnerId: true, classGroupId: true,
  academicYearId: true, status: true, enrolmentDate: true,
} as const;

const GUARDIAN_SELECT = {
  id: true, tenantId: true, schoolId: true, firstName: true, lastName: true, phoneNumber: true,
} as const;

// ── Section: AttendanceDb ────────────────────────────────────────────────────
// sessionDate is a @db.Date column (UTC midnight of the Kenyan school day).

const SESSION_SELECT = {
  id: true, tenantId: true, schoolId: true, classGroupId: true, sessionDate: true,
  status: true, takenByStaffId: true, takenAt: true, createdAt: true,
} as const;

const ATTENDANCE_RECORD_SELECT = {
  id: true, tenantId: true, sessionId: true, learnerId: true, status: true,
  reason: true, recordedAt: true,
} as const;

/** Inline upsert payload of AttendanceDb.upsertRecord. */
interface AttendanceRecordUpsert {
  tenantId: string;
  sessionId: string;
  learnerId: string;
  status: AttendanceMarkStatus;
  reason?: string | null;
}

// ── Section: AssessmentDb ────────────────────────────────────────────────────
// score is Decimal(7,2) in the schema and number|null on the port.

const PERIOD_SELECT = {
  id: true, tenantId: true, schoolId: true, termId: true, name: true,
  startDate: true, endDate: true, status: true,
} as const;

const ASSESSMENT_RECORD_SELECT = {
  id: true, tenantId: true, schoolId: true, learnerId: true, learningAreaId: true,
  assessmentPeriodId: true, score: true, grade: true, remarks: true,
  recordedByStaffId: true, recordedAt: true,
} as const;

// ── Section: SchoolStructureDb ───────────────────────────────────────────────

const YEAR_SELECT = {
  id: true, tenantId: true, schoolId: true, code: true, name: true,
  startDate: true, endDate: true, status: true, isCurrent: true,
} as const;

const TERM_FULL_SELECT = {
  id: true, tenantId: true, schoolId: true, academicYearId: true, code: true,
  name: true, startDate: true, endDate: true, status: true, isCurrent: true,
} as const;

const LEVEL_SELECT = {
  id: true, tenantId: true, schoolId: true, code: true, name: true,
  sequence: true, isActive: true,
} as const;

const CLASS_GROUP_SELECT = {
  id: true, tenantId: true, schoolId: true, academicYearId: true, educationLevelId: true,
  campusId: true, name: true, stream: true, capacity: true, classTeacherStaffId: true,
} as const;

const LEARNING_AREA_SELECT = {
  id: true, tenantId: true, schoolId: true, code: true, name: true,
  educationLevelId: true, isCore: true, isActive: true,
} as const;

const SLOT_SELECT = {
  id: true, tenantId: true, schoolId: true, termId: true, classGroupId: true,
  learningAreaId: true, staffId: true, dayOfWeek: true, startTime: true,
  endTime: true, classroom: true,
} as const;

// ── Section: FeesDb ──────────────────────────────────────────────────────────
// totalAmount / amount / customAmountOverride are Decimal(14,2) → number.

const FEE_CATEGORY_SELECT = {
  id: true, tenantId: true, schoolId: true, code: true, name: true,
  description: true, isActive: true,
} as const;

const FEE_STRUCTURE_SELECT = {
  id: true, tenantId: true, schoolId: true, name: true, academicYearId: true,
  termId: true, educationLevelId: true, classGroupId: true, boardingType: true,
  totalAmount: true, isActive: true,
} as const;

const FEE_ITEM_SELECT = {
  id: true, tenantId: true, feeStructureId: true, feeCategoryId: true,
  name: true, amount: true, isMandatory: true,
} as const;

const FEE_ASSIGNMENT_SELECT = {
  id: true, tenantId: true, schoolId: true, learnerId: true, feeStructureId: true,
  termId: true, customAmountOverride: true, status: true, assignedAt: true,
} as const;

function toFeeStructureRow(r: { totalAmount: unknown } & Record<string, unknown>): FeeStructureRow {
  return { ...(r as unknown as Omit<FeeStructureRow, "totalAmount">), totalAmount: Number(r.totalAmount) };
}

function toFeeItemRow(r: { amount: unknown } & Record<string, unknown>): FeeStructureItemRow {
  return { ...(r as unknown as Omit<FeeStructureItemRow, "amount">), amount: Number(r.amount) };
}

function toFeeAssignmentRow(r: {
  customAmountOverride: unknown; assignedAt: Date;
} & Record<string, unknown>): LearnerFeeAssignmentRow {
  return {
    ...(r as unknown as Omit<LearnerFeeAssignmentRow, "customAmountOverride">),
    customAmountOverride: dec(r.customAmountOverride),
  };
}

// ── Section: BillingDb ───────────────────────────────────────────────────────
// All money columns are Decimal(14,2) → number on the port.

const INVOICE_SELECT = {
  id: true, tenantId: true, schoolId: true, invoiceNumber: true, learnerId: true,
  termId: true, issueDate: true, dueDate: true, currency: true, totalAmount: true,
  amountPaid: true, status: true, notes: true, createdAt: true, updatedAt: true,
} as const;

const INVOICE_ITEM_SELECT = {
  id: true, tenantId: true, invoiceId: true, feeStructureItemId: true,
  description: true, quantity: true, unitAmount: true, lineTotal: true,
} as const;

const PAYMENT_SELECT = {
  id: true, tenantId: true, schoolId: true, reference: true, learnerId: true,
  payerName: true, payerPhone: true, method: true, amount: true, currency: true,
  status: true, paidAt: true, mpesaReceiptNumber: true, mpesaCheckoutRequestId: true,
  mpesaPhoneNumber: true, bankReference: true, notes: true, createdAt: true,
} as const;

const ALLOCATION_SELECT = {
  id: true, tenantId: true, paymentId: true, invoiceId: true, amount: true, allocatedAt: true,
} as const;

const RECEIPT_SELECT = {
  id: true, tenantId: true, schoolId: true, paymentId: true, receiptNumber: true,
  amount: true, issuedAt: true, issuedByUserId: true,
} as const;

function toInvoiceRow(r: { totalAmount: unknown; amountPaid: unknown } & Record<string, unknown>): InvoiceRow {
  return {
    ...(r as unknown as Omit<InvoiceRow, "totalAmount" | "amountPaid">),
    totalAmount: Number(r.totalAmount),
    amountPaid: Number(r.amountPaid),
  };
}

function toInvoiceItemRow(r: { unitAmount: unknown; lineTotal: unknown } & Record<string, unknown>): InvoiceItemRow {
  return {
    ...(r as unknown as Omit<InvoiceItemRow, "unitAmount" | "lineTotal">),
    unitAmount: Number(r.unitAmount),
    lineTotal: Number(r.lineTotal),
  };
}

function toPaymentRow(r: { amount: unknown } & Record<string, unknown>): PaymentRow {
  return { ...(r as unknown as Omit<PaymentRow, "amount">), amount: Number(r.amount) };
}

function toAllocationRow(r: { amount: unknown } & Record<string, unknown>): PaymentAllocationRow {
  return { ...(r as unknown as Omit<PaymentAllocationRow, "amount">), amount: Number(r.amount) };
}

function toReceiptRow(r: { amount: unknown } & Record<string, unknown>): ReceiptRow {
  return { ...(r as unknown as Omit<ReceiptRow, "amount">), amount: Number(r.amount) };
}

// ── Section: AdmissionsDbPort (extends LearnersDb) ───────────────────────────

const ENQUIRY_SELECT = {
  id: true, tenantId: true, schoolId: true, enquirerName: true, phoneNumber: true,
  email: true, learnerName: true, educationLevelId: true, source: true, status: true,
  notes: true, nextFollowUpAt: true, createdAt: true, updatedAt: true,
} as const;

const APPLICATION_SELECT = {
  id: true, tenantId: true, schoolId: true, applicationNumber: true,
  firstName: true, middleName: true, lastName: true, dateOfBirth: true, gender: true,
  educationLevelId: true, academicYearId: true, status: true, appliedAt: true,
  decidedAt: true, decisionNotes: true, convertedLearnerId: true,
} as const;

const DECISION_SELECT = {
  id: true, tenantId: true, schoolId: true, applicationId: true, decision: true,
  notes: true, decidedAt: true, decidedByUserId: true,
} as const;

/** Audit action whose payload carries the SCHEMA GAP 1 extension fields. */
const APPLICATION_CREATED_ACTION = "admission.application_created";

function extensionFields(payload: unknown): Record<string, unknown> {
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    return payload as Record<string, unknown>;
  }
  return {};
}

function toApplicationRow(
  r: Record<string, unknown>,
  ext: Record<string, unknown>,
): AdmissionApplicationRow {
  const converted = r.convertedLearnerId != null; // SCHEMA GAP 2: derived CONVERTED
  return {
    ...(r as unknown as Omit<AdmissionApplicationRow, "status" | "enquiryId" | "targetClassGroupId" | "guardianName" | "guardianPhone" | "previousSchool">),
    status: (converted ? "CONVERTED" : r.status) as AdmissionApplicationRow["status"],
    enquiryId: (ext.enquiryId as string | null | undefined) ?? null,
    targetClassGroupId: (ext.targetClassGroupId as string | undefined) ?? "",
    guardianName: (ext.guardianName as string | undefined) ?? "",
    guardianPhone: (ext.guardianPhone as string | undefined) ?? "",
    previousSchool: (ext.previousSchool as string | null | undefined) ?? null,
  };
}

// ── Section: IdentityDb (src/modules/identity/service.ts) ────────────────────

const USER_SELECT = {
  id: true, email: true, phoneNumber: true, fullName: true, status: true,
  isPlatformAdmin: true, emailVerifiedAt: true, lastLoginAt: true, createdAt: true,
} as const;

const INVITATION_SELECT = {
  id: true, tenantId: true, schoolId: true, type: true, email: true, tokenHash: true,
  roleId: true, status: true, invitedByUserId: true, expiresAt: true,
  acceptedAt: true, revokedAt: true, createdAt: true,
} as const;

const MEMBERSHIP_SELECT = {
  id: true, userId: true, tenantId: true, schoolId: true, status: true,
  invitedAt: true, activatedAt: true, suspendedAt: true, terminatedAt: true,
} as const;

// ── Section: PlatformReader + PlatformDb (src/modules/platform) ──────────────

const PLATFORM_TENANT_SELECT = {
  id: true, name: true, slug: true, status: true, contactName: true,
  contactPhone: true, contactEmail: true, provisionedAt: true, createdAt: true,
  updatedAt: true,
} as const;

const TENANT_DOMAIN_SELECT = {
  id: true, tenantId: true, domain: true, isPrimary: true, verifiedAt: true, createdAt: true,
} as const;

const SUBSCRIPTION_SELECT = {
  id: true, tenantId: true, plan: true, status: true,
  currentPeriodStart: true, currentPeriodEnd: true, notes: true,
} as const;

/** The structural record the adapter object must satisfy. */
export type SchoolManSysPrismaAdapter = MembershipReader & LearnersDb & AttendanceDb & AssessmentDb &
  SchoolStructureDb & FeesDb & BillingDb & AdmissionsDbPort & IdentityDb & PlatformReader & PlatformDb &
  AdapterExtensions;

/**
 * buildPrismaAdapter - the single Db implementation for every module port.
 * Methods are grouped with section banners per module and kept as one-liners
 * where the mapping is direct.
 */
export function buildPrismaAdapter(prisma: PrismaClient): SchoolManSysPrismaAdapter {
  // Decimal(7,2) → number|null mapper for assessment record rows.
  const toAssessmentRecordRow = (r: Record<string, unknown>): AssessmentRecordRow => {
    const base = r as unknown as Omit<AssessmentRecordRow, "score">;
    return { ...base, score: dec(r.score) };
  };

  // SCHEMA GAP 1 hydration: extension fields live in the application_created
  // audit payload (written by the service right after createApplication).
  const loadApplicationExtensions = async (client: PrismaClient, tenantId: string, applicationId: string): Promise<Record<string, unknown>> => {
    const audit = await client.auditLog.findFirst({
      where: { tenantId, entityType: "AdmissionApplication", action: APPLICATION_CREATED_ACTION, entityId: applicationId },
      orderBy: { createdAt: "desc" },
      select: { afterData: true },
    });
    return extensionFields(audit?.afterData);
  };

  const loadApplicationExtensionMap = async (client: PrismaClient, tenantId: string, applicationIds: string[]): Promise<Map<string, Record<string, unknown>>> => {
    const map = new Map<string, Record<string, unknown>>();
    if (applicationIds.length === 0) return map;
    const audits = await client.auditLog.findMany({
      where: { tenantId, entityType: "AdmissionApplication", action: APPLICATION_CREATED_ACTION, entityId: { in: applicationIds } },
      orderBy: { createdAt: "desc" },
      select: { entityId: true, afterData: true },
    });
    for (const a of audits) {
      if (a.entityId && !map.has(a.entityId)) map.set(a.entityId, extensionFields(a.afterData));
    }
    return map;
  };

  const adapter = {
    // ── MembershipReader ─────────────────────────────────────────────────────
    findTenant: (tenantId: string) =>
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, status: true } }),

    // Single-school release: one school per tenant; first created wins.
    findActiveSchool: (tenantId: string) =>
      prisma.school.findFirst({ where: { tenantId }, select: { id: true }, orderBy: { createdAt: "asc" } }),

    findMembership: (userId: string, tenantId: string) =>
      prisma.schoolMembership.findUnique({
        where: { userId_tenantId: { userId, tenantId } },
        select: { id: true, status: true },
      }),

    listRoleCodes: async (membershipId: string): Promise<string[]> => {
      const rows = await prisma.membershipRole.findMany({
        where: { membershipId },
        select: { role: { select: { code: true } } },
        orderBy: { roleId: "asc" },
      });
      return rows.map((r) => r.role.code);
    },

    listPermissionCodes: async (membershipId: string): Promise<string[]> => {
      const rows = await prisma.membershipRole.findMany({
        where: { membershipId },
        select: { role: { select: { permissions: { select: { permission: { select: { code: true } } } } } } },
      });
      return [...new Set(rows.flatMap((r) => r.role.permissions.map((rp) => rp.permission.code)))];
    },

    // ── LearnersDb ───────────────────────────────────────────────────────────
    findClassGroup: (tenantId: string, classGroupId: string) =>
      // Full row: satisfies LearnersDb/AttendanceDb ({ id, academicYearId, name })
      // and FeesDb ClassGroupRef ({ id, tenantId, academicYearId, educationLevelId, name }).
      prisma.classGroup.findFirst({ where: { id: classGroupId, tenantId }, select: CLASS_GROUP_SELECT }),

    findLearnerById: async (id: string): Promise<LearnerRow | null> => {
      const r = await prisma.learner.findUnique({ where: { id }, select: LEARNER_SELECT });
      return r as LearnerRow | null;
    },

    findLearnerByAdmission: async (tenantId: string, admissionNumber: string): Promise<LearnerRow | null> => {
      const r = await prisma.learner.findUnique({
        where: { tenantId_admissionNumber: { tenantId, admissionNumber } },
        select: LEARNER_SELECT,
      });
      return r as LearnerRow | null;
    },

    countLearners: (tenantId: string) => prisma.learner.count({ where: { tenantId } }),

    listLearners: async (where: { tenantId: string; status?: string; classGroupId?: string; search?: string; skip: number; take: number }) => {
      // Reference mock matches "<first> <last> <admission>" as one string; Prisma
      // cannot concatenate columns, so per-field contains (OR) approximates it
      // (equivalent for single-token searches - MySQL collation is case-insensitive).
      const filter = {
        tenantId: where.tenantId,
        ...(where.status ? { status: where.status as LearnerStatusValue } : {}),
        ...(where.classGroupId ? { enrolments: { some: { tenantId: where.tenantId, classGroupId: where.classGroupId } } } : {}),
        ...(where.search
          ? { OR: [
              { firstName: { contains: where.search } },
              { lastName: { contains: where.search } },
              { admissionNumber: { contains: where.search } },
            ] }
          : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.learner.findMany({ where: filter, orderBy: { createdAt: "asc" }, skip: where.skip, take: where.take, select: LEARNER_SELECT }),
        prisma.learner.count({ where: filter }),
      ]);
      return { rows: rows as LearnerRow[], total };
    },

    createLearner: async (data: Omit<LearnerRow, "id" | "createdAt">): Promise<LearnerRow> => {
      const r = await prisma.learner.create({ data: { ...data }, select: LEARNER_SELECT });
      return r as LearnerRow;
    },

    updateLearnerStatus: async (id: string, status: LearnerRow["status"]): Promise<void> => {
      await prisma.learner.update({ where: { id }, data: { status } });
    },

    createEnrolment: async (data: Omit<EnrolmentRow, "id">): Promise<EnrolmentRow> => {
      const r = await prisma.learnerEnrolment.create({ data: { ...data }, select: ENROLMENT_SELECT });
      return r as EnrolmentRow;
    },

    withdrawEnrolments: async (tenantId: string, learnerId: string, status: EnrolmentRow["status"]): Promise<void> => {
      // The ACTIVE enrolment(s) move to COMPLETED / TRANSFERRED_OUT (exitDate /
      // exitReason stay audit-only in the MVP service flow).
      await prisma.learnerEnrolment.updateMany({ where: { tenantId, learnerId, status: "ACTIVE" }, data: { status } });
    },

    findGuardian: async (tenantId: string, guardianId: string): Promise<GuardianRow | null> => {
      const r = await prisma.guardian.findFirst({ where: { id: guardianId, tenantId }, select: GUARDIAN_SELECT });
      return r as GuardianRow | null;
    },

    createGuardian: async (data: Omit<GuardianRow, "id">): Promise<GuardianRow> => {
      // Port/schema mismatch: phoneNumber is optional-nullable on GuardianRow but a
      // REQUIRED schema column (see header). The DB stays the backstop.
      const r = await prisma.guardian.create({
        data: { tenantId: data.tenantId, schoolId: data.schoolId, firstName: data.firstName, lastName: data.lastName, phoneNumber: data.phoneNumber as string },
        select: GUARDIAN_SELECT,
      });
      return r as GuardianRow;
    },

    createGuardianLink: async (data: { tenantId: string; schoolId: string; learnerId: string; guardianId: string; relationship: string; isPrimaryContact: boolean; accessLevel: string }): Promise<void> => {
      await prisma.guardianLink.create({
        data: {
          tenantId: data.tenantId, learnerId: data.learnerId, guardianId: data.guardianId,
          relationship: data.relationship as GuardianRelationship,
          isPrimaryContact: data.isPrimaryContact,
          accessLevel: data.accessLevel as GuardianAccessLevelValue,
        },
      });
    },

    createIdentifier: async (data: { tenantId: string; learnerId: string; type: string; identifierValue: string; issuedBy?: string }): Promise<void> => {
      await prisma.learnerIdentifier.create({
        data: { tenantId: data.tenantId, learnerId: data.learnerId, type: data.type as LearnerIdentifierType, identifierValue: data.identifierValue, issuedBy: data.issuedBy ?? null },
      });
    },

    // ── AttendanceDb ─────────────────────────────────────────────────────────
    findSessionById: async (id: string): Promise<SessionRow | null> => {
      const r = await prisma.attendanceSession.findUnique({ where: { id }, select: SESSION_SELECT });
      return r as SessionRow | null;
    },

    findSessionByClassAndDate: async (tenantId: string, classGroupId: string, sessionDate: Date): Promise<SessionRow | null> => {
      const r = await prisma.attendanceSession.findUnique({
        where: { tenantId_classGroupId_sessionDate: { tenantId, classGroupId, sessionDate } },
        select: SESSION_SELECT,
      });
      return r as SessionRow | null;
    },

    createSession: async (data: Omit<SessionRow, "id" | "createdAt">): Promise<SessionRow> => {
      const r = await prisma.attendanceSession.create({ data: { ...data }, select: SESSION_SELECT });
      return r as SessionRow;
    },

    updateSessionStatus: async (id: string, status: SessionRow["status"], patch?: { takenAt?: Date }): Promise<void> => {
      await prisma.attendanceSession.update({
        where: { id },
        data: { status, ...(patch?.takenAt !== undefined ? { takenAt: patch.takenAt } : {}) },
      });
    },

    listEnrolledLearnerIds: async (tenantId: string, classGroupId: string): Promise<string[]> => {
      const rows = await prisma.learnerEnrolment.findMany({
        where: { tenantId, classGroupId, status: "ACTIVE" },
        select: { learnerId: true },
      });
      return rows.map((r) => r.learnerId);
    },

    findRecordById: async (id: string): Promise<AttendanceRecordRow | null> => {
      const r = await prisma.attendanceRecord.findUnique({ where: { id }, select: ATTENDANCE_RECORD_SELECT });
      return r as AttendanceRecordRow | null;
    },

    listRecordsForSession: async (tenantId: string, sessionId: string): Promise<AttendanceRecordRow[]> => {
      const rows = await prisma.attendanceRecord.findMany({
        where: { tenantId, sessionId },
        select: ATTENDANCE_RECORD_SELECT,
        orderBy: { learnerId: "asc" },
      });
      return rows as AttendanceRecordRow[];
    },

    updateRecord: async (id: string, data: { status: AttendanceMarkStatus; reason?: string | null }): Promise<void> => {
      await prisma.attendanceRecord.update({ where: { id }, data: { status: data.status, reason: data.reason ?? null } });
    },

    listSessions: async (where: { tenantId: string; classGroupId?: string; dateFrom?: Date; dateTo?: Date; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.classGroupId ? { classGroupId: where.classGroupId } : {}),
        ...(where.dateFrom || where.dateTo
          ? { sessionDate: { ...(where.dateFrom ? { gte: where.dateFrom } : {}), ...(where.dateTo ? { lte: where.dateTo } : {}) } }
          : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.attendanceSession.findMany({ where: filter, orderBy: { sessionDate: "desc" }, skip: where.skip, take: where.take, select: SESSION_SELECT }),
        prisma.attendanceSession.count({ where: filter }),
      ]);
      return { rows: rows as SessionRow[], total };
    },

    aggregateReport: async (where: { tenantId: string; classGroupId: string; dateFrom?: Date; dateTo?: Date }) => {
      const sessionFilter = {
        tenantId: where.tenantId,
        classGroupId: where.classGroupId,
        ...(where.dateFrom || where.dateTo
          ? { sessionDate: { ...(where.dateFrom ? { gte: where.dateFrom } : {}), ...(where.dateTo ? { lte: where.dateTo } : {}) } }
          : {}),
      };
      const [sessionsCount, groups] = await prisma.$transaction([
        prisma.attendanceSession.count({ where: sessionFilter }),
        prisma.attendanceRecord.groupBy({
          by: ["status"],
          where: { tenantId: where.tenantId, session: { is: sessionFilter } },
          orderBy: [{ status: "asc" }],
          _count: { _all: true },
        }),
      ]);
      const countBy = (status: string) =>
        Number((groups.find((g) => g.status === status)?._count as unknown as { _all: number } | undefined)?._all ?? 0);
      return {
        sessionsCount,
        present: countBy("PRESENT"),
        absent: countBy("ABSENT"),
        late: countBy("LATE"),
        excused: countBy("EXCUSED"),
      };
    },

    // ── AssessmentDb ─────────────────────────────────────────────────────────
    findTerm: async (tenantId: string, termId: string): Promise<TermLookup | null> => {
      // Full row: superset of AssessmentDb TermLookup and FeesDb AcademicTermRef.
      const r = await prisma.academicTerm.findFirst({ where: { id: termId, tenantId }, select: TERM_FULL_SELECT });
      return r as TermLookup | null;
    },

    findPeriodById: async (periodId: string): Promise<PeriodRow | null> => {
      const r = await prisma.assessmentPeriod.findUnique({ where: { id: periodId }, select: PERIOD_SELECT });
      return r as PeriodRow | null;
    },

    findPeriodByTermAndName: async (tenantId: string, termId: string, name: string): Promise<PeriodRow | null> => {
      const r = await prisma.assessmentPeriod.findFirst({ where: { tenantId, termId, name }, select: PERIOD_SELECT });
      return r as PeriodRow | null;
    },

    listPeriods: async (tenantId: string, termId?: string): Promise<PeriodRow[]> => {
      const rows = await prisma.assessmentPeriod.findMany({
        where: { tenantId, ...(termId ? { termId } : {}) },
        select: PERIOD_SELECT,
        orderBy: { startDate: "asc" },
      });
      return rows as PeriodRow[];
    },

    createPeriod: async (data: Omit<PeriodRow, "id">): Promise<PeriodRow> => {
      const r = await prisma.assessmentPeriod.create({ data: { ...data }, select: PERIOD_SELECT });
      return r as PeriodRow;
    },

    updatePeriodStatus: async (id: string, status: PeriodRow["status"]): Promise<void> => {
      await prisma.assessmentPeriod.update({ where: { id }, data: { status } });
    },

    findEnrolmentForLearnerInYear: async (tenantId: string, learnerId: string, academicYearId: string): Promise<EnrolmentLookup | null> => {
      const r = await prisma.learnerEnrolment.findUnique({
        where: { tenantId_learnerId_academicYearId: { tenantId, learnerId, academicYearId } },
        select: { id: true, learnerId: true, classGroupId: true, academicYearId: true, status: true, enrolmentDate: true },
      });
      return r as EnrolmentLookup | null;
    },

    findLearningArea: async (tenantId: string, learningAreaId: string): Promise<LearningAreaLookup | null> => {
      // Full row: superset of AssessmentDb LearningAreaLookup and SchoolStructureDb LearningAreaRow.
      const r = await prisma.learningArea.findFirst({ where: { id: learningAreaId, tenantId }, select: LEARNING_AREA_SELECT });
      return r as LearningAreaLookup | null;
    },

    findRecord: async (tenantId: string, learnerId: string, learningAreaId: string, assessmentPeriodId: string): Promise<AssessmentRecordRow | null> => {
      const r = await prisma.assessmentRecord.findUnique({
        where: { tenantId_learnerId_learningAreaId_assessmentPeriodId: { tenantId, learnerId, learningAreaId, assessmentPeriodId } },
        select: ASSESSMENT_RECORD_SELECT,
      });
      return r ? toAssessmentRecordRow(r) : null;
    },

    listRecordsForClass: async (where: { tenantId: string; classGroupId: string; periodId: string }): Promise<AssessmentRecordRow[]> => {
      // Marks grid join: records of learners with an enrolment in the class group
      // (reference mock joins by tenant+class without an enrolment-status filter).
      const rows = await prisma.assessmentRecord.findMany({
        where: {
          tenantId: where.tenantId,
          assessmentPeriodId: where.periodId,
          learner: { is: { enrolments: { some: { tenantId: where.tenantId, classGroupId: where.classGroupId } } } },
        },
        select: ASSESSMENT_RECORD_SELECT,
        orderBy: { recordedAt: "asc" },
      });
      return rows.map(toAssessmentRecordRow);
    },

    listRecordsForLearner: async (where: { tenantId: string; learnerId: string; periodId: string }): Promise<AssessmentRecordRow[]> => {
      const rows = await prisma.assessmentRecord.findMany({
        where: { tenantId: where.tenantId, learnerId: where.learnerId, assessmentPeriodId: where.periodId },
        select: ASSESSMENT_RECORD_SELECT,
        orderBy: { recordedAt: "asc" },
      });
      return rows.map(toAssessmentRecordRow);
    },

    // ── SchoolStructureDb ────────────────────────────────────────────────────
    findAcademicYearById: async (id: string): Promise<AcademicYearRow | null> => {
      const r = await prisma.academicYear.findUnique({ where: { id }, select: YEAR_SELECT });
      return r as AcademicYearRow | null;
    },

    findAcademicYearByCode: async (tenantId: string, code: string): Promise<AcademicYearRow | null> => {
      // Tenant-wide findFirst: the schema unique is [tenantId, schoolId, code];
      // correct under the single-school-per-tenant MVP rule (see header).
      const r = await prisma.academicYear.findFirst({ where: { tenantId, code }, select: YEAR_SELECT });
      return r as AcademicYearRow | null;
    },

    createAcademicYear: async (data: Omit<AcademicYearRow, "id">): Promise<AcademicYearRow> => {
      const r = await prisma.academicYear.create({ data: { ...data }, select: YEAR_SELECT });
      return r as AcademicYearRow;
    },

    listAcademicYears: async (tenantId: string): Promise<AcademicYearRow[]> => {
      const rows = await prisma.academicYear.findMany({
        where: { tenantId },
        select: YEAR_SELECT,
        orderBy: { startDate: "asc" },
      });
      return rows as AcademicYearRow[];
    },

    clearCurrentYearFlags: async (tenantId: string, schoolId: string, keepId?: string): Promise<void> => {
      // Idempotent pre-clear; the atomic clear+set pair lives in setCurrentYearFlag.
      await prisma.academicYear.updateMany({
        where: { tenantId, schoolId, isCurrent: true, ...(keepId ? { id: { not: keepId } } : {}) },
        data: { isCurrent: false },
      });
    },

    setCurrentYearFlag: async (id: string, isCurrent: boolean): Promise<void> => {
      if (!isCurrent) {
        await prisma.academicYear.update({ where: { id }, data: { isCurrent: false } });
        return;
      }
      // Atomic clear-others + set (header §4): update throws P2025 when the id
      // is missing, matching plain-update semantics.
      await prisma.$transaction(async (tx) => {
        const year = await tx.academicYear.findUnique({ where: { id }, select: { tenantId: true, schoolId: true } });
        if (!year) throw new Error(`Academic year ${id} not found`);
        await tx.academicYear.updateMany({
          where: { tenantId: year.tenantId, schoolId: year.schoolId, isCurrent: true, id: { not: id } },
          data: { isCurrent: false },
        });
        await tx.academicYear.update({ where: { id }, data: { isCurrent: true } });
      });
    },

    findTermById: async (id: string): Promise<AcademicTermRow | null> => {
      // Full row: also serves BillingDb.findTermById (TermRefRow is a subset).
      const r = await prisma.academicTerm.findUnique({ where: { id }, select: TERM_FULL_SELECT });
      return r as AcademicTermRow | null;
    },

    findTermByCode: async (tenantId: string, academicYearId: string, code: string): Promise<AcademicTermRow | null> => {
      const r = await prisma.academicTerm.findUnique({
        where: { tenantId_academicYearId_code: { tenantId, academicYearId, code } },
        select: TERM_FULL_SELECT,
      });
      return r as AcademicTermRow | null;
    },

    listTerms: async (tenantId: string): Promise<AcademicTermRow[]> => {
      const rows = await prisma.academicTerm.findMany({
        where: { tenantId },
        select: TERM_FULL_SELECT,
        orderBy: { startDate: "asc" },
      });
      return rows as AcademicTermRow[];
    },

    createTerm: async (data: Omit<AcademicTermRow, "id">): Promise<AcademicTermRow> => {
      const r = await prisma.academicTerm.create({ data: { ...data }, select: TERM_FULL_SELECT });
      return r as AcademicTermRow;
    },

    clearCurrentTermFlags: async (tenantId: string, schoolId: string, keepId?: string): Promise<void> => {
      await prisma.academicTerm.updateMany({
        where: { tenantId, schoolId, isCurrent: true, ...(keepId ? { id: { not: keepId } } : {}) },
        data: { isCurrent: false },
      });
    },

    setCurrentTermFlag: async (id: string, isCurrent: boolean): Promise<void> => {
      if (!isCurrent) {
        await prisma.academicTerm.update({ where: { id }, data: { isCurrent: false } });
        return;
      }
      await prisma.$transaction(async (tx) => {
        const term = await tx.academicTerm.findUnique({ where: { id }, select: { tenantId: true, schoolId: true } });
        if (!term) throw new Error(`Academic term ${id} not found`);
        await tx.academicTerm.updateMany({
          where: { tenantId: term.tenantId, schoolId: term.schoolId, isCurrent: true, id: { not: id } },
          data: { isCurrent: false },
        });
        await tx.academicTerm.update({ where: { id }, data: { isCurrent: true } });
      });
    },

    findEducationLevel: async (tenantId: string, id: string) => {
      const r = await prisma.educationLevel.findFirst({ where: { id, tenantId }, select: { id: true } });
      return r ? { id: r.id } : null;
    },

    findEducationLevelByCode: async (tenantId: string, code: string) => {
      const r = await prisma.educationLevel.findFirst({ where: { tenantId, code }, select: { id: true } });
      return r ? { id: r.id } : null;
    },

    createEducationLevel: async (data: Omit<EducationLevelRow, "id">): Promise<EducationLevelRow> => {
      const r = await prisma.educationLevel.create({ data: { ...data }, select: LEVEL_SELECT });
      return r as EducationLevelRow;
    },

    listEducationLevels: async (tenantId: string): Promise<EducationLevelRow[]> => {
      const rows = await prisma.educationLevel.findMany({
        where: { tenantId },
        select: LEVEL_SELECT,
        orderBy: { sequence: "asc" },
      });
      return rows as EducationLevelRow[];
    },

    findClassGroupById: async (id: string): Promise<ClassGroupRow | null> => {
      const r = await prisma.classGroup.findUnique({ where: { id }, select: CLASS_GROUP_SELECT });
      return r as ClassGroupRow | null;
    },

    findClassGroupByName: async (tenantId: string, academicYearId: string, name: string): Promise<ClassGroupRow | null> => {
      // Tenant-wide (schema unique adds schoolId; single-school MVP rule).
      const r = await prisma.classGroup.findFirst({ where: { tenantId, academicYearId, name }, select: CLASS_GROUP_SELECT });
      return r as ClassGroupRow | null;
    },

    createClassGroup: async (data: Omit<ClassGroupRow, "id">): Promise<ClassGroupRow> => {
      const r = await prisma.classGroup.create({ data: { ...data }, select: CLASS_GROUP_SELECT });
      return r as ClassGroupRow;
    },

    listClassGroups: async (tenantId: string, academicYearId?: string): Promise<ClassGroupRow[]> => {
      const rows = await prisma.classGroup.findMany({
        where: { tenantId, ...(academicYearId ? { academicYearId } : {}) },
        select: CLASS_GROUP_SELECT,
        orderBy: { name: "asc" },
      });
      return rows as ClassGroupRow[];
    },

    findLearningAreaById: async (id: string): Promise<LearningAreaRow | null> => {
      const r = await prisma.learningArea.findUnique({ where: { id }, select: LEARNING_AREA_SELECT });
      return r as LearningAreaRow | null;
    },

    findLearningAreaByCode: async (tenantId: string, code: string): Promise<LearningAreaRow | null> => {
      const r = await prisma.learningArea.findFirst({ where: { tenantId, code }, select: LEARNING_AREA_SELECT });
      return r as LearningAreaRow | null;
    },

    listLearningAreas: async (tenantId: string): Promise<LearningAreaRow[]> => {
      const rows = await prisma.learningArea.findMany({
        where: { tenantId, isActive: true },
        select: LEARNING_AREA_SELECT,
        orderBy: { name: "asc" },
      });
      return rows as LearningAreaRow[];
    },

    createLearningArea: async (data: Omit<LearningAreaRow, "id">): Promise<LearningAreaRow> => {
      const r = await prisma.learningArea.create({ data: { ...data }, select: LEARNING_AREA_SELECT });
      return r as LearningAreaRow;
    },

    findStaff: async (tenantId: string, staffId: string) => {
      const r = await prisma.staff.findFirst({ where: { id: staffId, tenantId }, select: { id: true } });
      return r ? { id: r.id } : null;
    },

    findTimetableSlotById: async (id: string): Promise<TimetableSlotRow | null> => {
      const r = await prisma.timetableSlot.findUnique({ where: { id }, select: SLOT_SELECT });
      return r as TimetableSlotRow | null;
    },

    findOverlappingSlots: async (query: OverlapQuery): Promise<TimetableSlotRow[]> => {
      // Half-open interval overlap (startA < endB && startB < endA). startTime/
      // endTime are "HH:mm" strings that sort lexicographically, but Prisma cannot
      // compare two columns, so the day/term/scope candidates are fetched and the
      // interval test applied in JS.
      const candidates = await prisma.timetableSlot.findMany({
        where: {
          tenantId: query.tenantId,
          termId: query.termId,
          dayOfWeek: query.dayOfWeek,
          ...(query.classGroupId ? { classGroupId: query.classGroupId } : {}),
          ...(query.staffId ? { staffId: query.staffId } : {}),
          ...(query.excludeSlotId ? { id: { not: query.excludeSlotId } } : {}),
        },
        select: SLOT_SELECT,
      });
      return (candidates as TimetableSlotRow[]).filter(
        (s) => s.startTime < query.endTime && query.startTime < s.endTime,
      );
    },

    createTimetableSlot: async (data: Omit<TimetableSlotRow, "id">): Promise<TimetableSlotRow> => {
      const r = await prisma.timetableSlot.create({ data: { ...data }, select: SLOT_SELECT });
      return r as TimetableSlotRow;
    },

    updateTimetableSlot: async (id: string, data: Omit<TimetableSlotRow, "id" | "tenantId" | "schoolId">): Promise<TimetableSlotRow> => {
      const r = await prisma.timetableSlot.update({ where: { id }, data: { ...data }, select: SLOT_SELECT });
      return r as TimetableSlotRow;
    },

    listTimetableSlots: async (where: { tenantId: string; classGroupId?: string; termId?: string }): Promise<TimetableSlotRow[]> => {
      const rows = await prisma.timetableSlot.findMany({
        where: {
          tenantId: where.tenantId,
          ...(where.classGroupId ? { classGroupId: where.classGroupId } : {}),
          ...(where.termId ? { termId: where.termId } : {}),
        },
        select: SLOT_SELECT,
      });
      return rows as TimetableSlotRow[];
    },

    // ── Shared audit writer (identical AuditEntry shape on every port) ───────
    writeAudit: async (entry: LearnersAuditEntry): Promise<void> => {
      await prisma.auditLog.create({
        data: {
          tenantId: entry.tenantId ?? null,
          actorUserId: entry.actorUserId,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId ?? null,
          beforeData: jsonCol(entry.beforeData),
          afterData: jsonCol(entry.afterData),
          ipAddress: entry.ipAddress ?? null,
          userAgent: entry.userAgent ?? null,
        },
      });
    },

    // ── FeesDb ───────────────────────────────────────────────────────────────
    findFeeCategoryByCode: async (tenantId: string, code: string): Promise<FeeCategoryRow | null> => {
      const r = await prisma.feeCategory.findFirst({ where: { tenantId, code }, select: FEE_CATEGORY_SELECT });
      return r as FeeCategoryRow | null;
    },

    findFeeCategoryById: async (tenantId: string, id: string): Promise<FeeCategoryRow | null> => {
      const r = await prisma.feeCategory.findFirst({ where: { id, tenantId }, select: FEE_CATEGORY_SELECT });
      return r as FeeCategoryRow | null;
    },

    findStructureByName: async (tenantId: string, termId: string, classGroupId: string, name: string): Promise<FeeStructureRow | null> => {
      const r = await prisma.feeStructure.findFirst({ where: { tenantId, termId, classGroupId, name }, select: FEE_STRUCTURE_SELECT });
      return r ? toFeeStructureRow(r) : null;
    },

    findStructureById: async (id: string): Promise<FeeStructureRow | null> => {
      const r = await prisma.feeStructure.findUnique({ where: { id }, select: FEE_STRUCTURE_SELECT });
      return r ? toFeeStructureRow(r) : null;
    },

    listItemsForStructure: async (tenantId: string, feeStructureId: string): Promise<FeeStructureItemRow[]> => {
      const rows = await prisma.feeStructureItem.findMany({ where: { tenantId, feeStructureId }, select: FEE_ITEM_SELECT });
      return rows.map(toFeeItemRow);
    },

    listAssignmentsForLearner: async (tenantId: string, learnerId: string, status?: "ACTIVE" | "CANCELLED"): Promise<LearnerFeeAssignmentRow[]> => {
      const rows = await prisma.learnerFeeAssignment.findMany({
        where: { tenantId, learnerId, ...(status ? { status } : {}) },
        select: FEE_ASSIGNMENT_SELECT,
      });
      return rows.map(toFeeAssignmentRow);
    },

    listStructures: async (where: { tenantId: string; termId?: string; classGroupId?: string; academicYearId?: string; isActive?: boolean; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.termId ? { termId: where.termId } : {}),
        ...(where.classGroupId ? { classGroupId: where.classGroupId } : {}),
        ...(where.academicYearId ? { academicYearId: where.academicYearId } : {}),
        ...(where.isActive !== undefined ? { isActive: where.isActive } : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.feeStructure.findMany({ where: filter, orderBy: { id: "asc" }, skip: where.skip, take: where.take, select: FEE_STRUCTURE_SELECT }),
        prisma.feeStructure.count({ where: filter }),
      ]);
      return { rows: rows.map(toFeeStructureRow), total };
    },

    listAssignments: async (where: { tenantId: string; learnerId?: string; feeStructureId?: string; termId?: string; status?: "ACTIVE" | "CANCELLED"; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.learnerId ? { learnerId: where.learnerId } : {}),
        ...(where.feeStructureId ? { feeStructureId: where.feeStructureId } : {}),
        ...(where.termId ? { termId: where.termId } : {}),
        ...(where.status ? { status: where.status } : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.learnerFeeAssignment.findMany({ where: filter, orderBy: { assignedAt: "desc" }, skip: where.skip, take: where.take, select: FEE_ASSIGNMENT_SELECT }),
        prisma.learnerFeeAssignment.count({ where: filter }),
      ]);
      return { rows: rows.map(toFeeAssignmentRow), total };
    },

    createFeeCategory: async (data: Omit<FeeCategoryRow, "id">): Promise<FeeCategoryRow> => {
      const r = await prisma.feeCategory.create({ data: { ...data }, select: FEE_CATEGORY_SELECT });
      return r as FeeCategoryRow;
    },

    createFeeStructure: async (data: Omit<FeeStructureRow, "id">): Promise<FeeStructureRow> => {
      const r = await prisma.feeStructure.create({ data: { ...data }, select: FEE_STRUCTURE_SELECT });
      return toFeeStructureRow(r);
    },

    createStructureItem: async (data: Omit<FeeStructureItemRow, "id">): Promise<FeeStructureItemRow> => {
      const r = await prisma.feeStructureItem.create({ data: { ...data }, select: FEE_ITEM_SELECT });
      return toFeeItemRow(r);
    },

    updateStructureTotal: async (feeStructureId: string, totalAmount: number): Promise<void> => {
      await prisma.feeStructure.update({ where: { id: feeStructureId }, data: { totalAmount } });
    },

    listFeeCategories: async (tenantId: string): Promise<FeeCategoryRow[]> => {
      const rows = await prisma.feeCategory.findMany({
        where: { tenantId, isActive: true },
        select: FEE_CATEGORY_SELECT,
        orderBy: { code: "asc" },
      });
      return rows as FeeCategoryRow[];
    },

    findAssignmentById: async (id: string): Promise<LearnerFeeAssignmentRow | null> => {
      const r = await prisma.learnerFeeAssignment.findUnique({ where: { id }, select: FEE_ASSIGNMENT_SELECT });
      return r ? toFeeAssignmentRow(r) : null;
    },

    updateAssignmentStatus: async (id: string, status: "ACTIVE" | "CANCELLED", activeKey: string | null): Promise<void> => {
      await prisma.learnerFeeAssignment.update({
        where: { id },
        data: { status: status as FeeAssignmentStatusValue, activeKey },
      });
    },

    createFeeAssignment: async (data: Omit<LearnerFeeAssignmentRow, "id" | "assignedAt">): Promise<LearnerFeeAssignmentRow> => {
      const r = await prisma.learnerFeeAssignment.create({
        data: { ...data, status: data.status as FeeAssignmentStatusValue },
        select: FEE_ASSIGNMENT_SELECT,
      });
      return toFeeAssignmentRow(r);
    },

    // ── BillingDb ────────────────────────────────────────────────────────────
    // findLearnerById / findTermById: served by the full-row implementations
    // above (LearnerRow and AcademicTermRow are supersets of the billing refs).

    /** The fees seam (CONTRACT.md §7): ACTIVE assignments whose structure term
     *  matches contribute their items as lines, or one structure-named line
     *  when the assignment carries customAmountOverride. Mirrors
     *  computeLearnerTermCharges at the DB level, minus the permission guard. */
    listChargeLines: async (tenantId: string, learnerId: string, termId: string): Promise<ChargeLine[]> => {
      const assignments = await prisma.learnerFeeAssignment.findMany({
        where: { tenantId, learnerId, status: "ACTIVE", feeStructure: { is: { termId } } },
        select: { feeStructureId: true, customAmountOverride: true, feeStructure: { select: { name: true } } },
        orderBy: { assignedAt: "asc" },
      });
      const structureIds = [...new Set(assignments.map((a) => a.feeStructureId))];
      const items = structureIds.length
        ? await prisma.feeStructureItem.findMany({ where: { tenantId, feeStructureId: { in: structureIds } }, select: FEE_ITEM_SELECT })
        : [];
      const itemsByStructure = new Map<string, FeeStructureItemRow[]>();
      for (const item of items.map(toFeeItemRow)) {
        const list = itemsByStructure.get(item.feeStructureId) ?? [];
        list.push(item);
        itemsByStructure.set(item.feeStructureId, list);
      }
      const lines: ChargeLine[] = [];
      for (const a of assignments) {
        if (a.customAmountOverride != null) {
          lines.push({ feeStructureItemId: null, description: a.feeStructure.name, quantity: 1, unitAmount: round2(Number(a.customAmountOverride)) });
          continue;
        }
        for (const item of itemsByStructure.get(a.feeStructureId) ?? []) {
          lines.push({ feeStructureItemId: item.id, description: item.name, quantity: 1, unitAmount: round2(item.amount) });
        }
      }
      return lines;
    },

    findInvoiceById: async (id: string): Promise<InvoiceRow | null> => {
      const r = await prisma.invoice.findUnique({ where: { id }, select: INVOICE_SELECT });
      return r ? toInvoiceRow(r) : null;
    },

    findInvoiceByNumber: async (tenantId: string, invoiceNumber: string): Promise<InvoiceRow | null> => {
      const r = await prisma.invoice.findUnique({
        where: { tenantId_invoiceNumber: { tenantId, invoiceNumber } },
        select: INVOICE_SELECT,
      });
      return r ? toInvoiceRow(r) : null;
    },

    countInvoices: (tenantId: string) => prisma.invoice.count({ where: { tenantId } }),

    listInvoices: async (where: { tenantId: string; learnerId?: string; termId?: string; status?: string; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.learnerId ? { learnerId: where.learnerId } : {}),
        ...(where.termId ? { termId: where.termId } : {}),
        // Unknown status strings surface as Prisma validation errors (500
        // INTERNAL) rather than silently dropping the filter - deliberate.
        ...(where.status ? { status: where.status as InvoiceStatus } : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.invoice.findMany({ where: filter, orderBy: { createdAt: "desc" }, skip: where.skip, take: where.take, select: INVOICE_SELECT }),
        prisma.invoice.count({ where: filter }),
      ]);
      return { rows: rows.map(toInvoiceRow), total };
    },

    createInvoice: async (data: Omit<InvoiceRow, "id" | "createdAt" | "updatedAt">): Promise<InvoiceRow> => {
      const r = await prisma.invoice.create({ data: { ...data }, select: INVOICE_SELECT });
      return toInvoiceRow(r);
    },

    createInvoiceItems: async (items: Array<Omit<InvoiceItemRow, "id">>): Promise<InvoiceItemRow[]> => {
      // One atomic batch (header §5): the invoice never ships half-invoiced.
      const rows = await prisma.$transaction(items.map((item) => prisma.invoiceItem.create({ data: { ...item }, select: INVOICE_ITEM_SELECT })));
      return rows.map(toInvoiceItemRow);
    },

    updateInvoiceStatusAndPaid: async (id: string, amountPaid: number, status: InvoiceRow["status"]): Promise<void> => {
      await prisma.invoice.update({ where: { id }, data: { amountPaid, status } });
    },

    findPaymentById: async (id: string): Promise<PaymentRow | null> => {
      const r = await prisma.payment.findUnique({ where: { id }, select: PAYMENT_SELECT });
      return r ? toPaymentRow(r) : null;
    },

    findPaymentByReference: async (tenantId: string, reference: string): Promise<PaymentRow | null> => {
      const r = await prisma.payment.findUnique({
        where: { tenantId_reference: { tenantId, reference } },
        select: PAYMENT_SELECT,
      });
      return r ? toPaymentRow(r) : null;
    },

    countPayments: (tenantId: string) => prisma.payment.count({ where: { tenantId } }),

    listPayments: async (where: { tenantId: string; learnerId?: string; status?: string; method?: string; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.learnerId ? { learnerId: where.learnerId } : {}),
        ...(where.status ? { status: where.status as PaymentStatus } : {}),
        ...(where.method ? { method: where.method as PaymentMethod } : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.payment.findMany({ where: filter, orderBy: { createdAt: "desc" }, skip: where.skip, take: where.take, select: PAYMENT_SELECT }),
        prisma.payment.count({ where: filter }),
      ]);
      return { rows: rows.map(toPaymentRow), total };
    },

    createPayment: async (data: Omit<PaymentRow, "id" | "createdAt">): Promise<PaymentRow> => {
      const r = await prisma.payment.create({ data: { ...data }, select: PAYMENT_SELECT });
      return toPaymentRow(r);
    },

    updatePaymentStatus: async (id: string, status: PaymentRow["status"]): Promise<void> => {
      await prisma.payment.update({ where: { id }, data: { status } });
    },

    listAllocationsForPayment: async (paymentId: string): Promise<PaymentAllocationRow[]> => {
      const rows = await prisma.paymentAllocation.findMany({ where: { paymentId }, select: ALLOCATION_SELECT, orderBy: { allocatedAt: "asc" } });
      return rows.map(toAllocationRow);
    },

    createAllocation: async (data: { tenantId: string; paymentId: string; invoiceId: string; amount: number }): Promise<PaymentAllocationRow> => {
      const r = await prisma.paymentAllocation.create({ data: { ...data }, select: ALLOCATION_SELECT });
      return toAllocationRow(r);
    },

    countAllocationsForInvoice: (invoiceId: string) => prisma.paymentAllocation.count({ where: { invoiceId } }),

    findReceiptByPaymentId: async (paymentId: string): Promise<ReceiptRow | null> => {
      const r = await prisma.receipt.findFirst({ where: { paymentId }, select: RECEIPT_SELECT });
      return r ? toReceiptRow(r) : null;
    },

    findReceiptByNumber: async (tenantId: string, receiptNumber: string): Promise<ReceiptRow | null> => {
      const r = await prisma.receipt.findUnique({
        where: { tenantId_receiptNumber: { tenantId, receiptNumber } },
        select: RECEIPT_SELECT,
      });
      return r ? toReceiptRow(r) : null;
    },

    countReceipts: (tenantId: string) => prisma.receipt.count({ where: { tenantId } }),

    listReceipts: async (where: { tenantId: string; paymentId?: string; skip: number; take: number }) => {
      const filter = { tenantId: where.tenantId, ...(where.paymentId ? { paymentId: where.paymentId } : {}) };
      const [rows, total] = await prisma.$transaction([
        prisma.receipt.findMany({ where: filter, orderBy: { issuedAt: "desc" }, skip: where.skip, take: where.take, select: RECEIPT_SELECT }),
        prisma.receipt.count({ where: filter }),
      ]);
      return { rows: rows.map(toReceiptRow), total };
    },

    createReceipt: async (data: Omit<ReceiptRow, "id" | "issuedAt">): Promise<ReceiptRow> => {
      const r = await prisma.receipt.create({ data: { ...data }, select: RECEIPT_SELECT });
      return toReceiptRow(r);
    },

    // ── AdmissionsDbPort (extends LearnersDb; LearnersDb members above) ──────
    createEnquiry: async (data: Omit<AdmissionEnquiryRow, "id" | "createdAt" | "updatedAt">): Promise<AdmissionEnquiryRow> => {
      const r = await prisma.admissionEnquiry.create({
        data: { ...data, source: data.source as EnquirySource, status: data.status as EnquiryStatus },
        select: ENQUIRY_SELECT,
      });
      return r as AdmissionEnquiryRow;
    },

    findEnquiryById: async (id: string): Promise<AdmissionEnquiryRow | null> => {
      const r = await prisma.admissionEnquiry.findUnique({ where: { id }, select: ENQUIRY_SELECT });
      return r as AdmissionEnquiryRow | null;
    },

    updateEnquiryStatus: async (id: string, status: AdmissionEnquiryRow["status"]): Promise<void> => {
      await prisma.admissionEnquiry.update({ where: { id }, data: { status } });
    },

    listEnquiries: async (where: { tenantId: string; status?: string; skip: number; take: number }) => {
      const filter = { tenantId: where.tenantId, ...(where.status ? { status: where.status as EnquiryStatus } : {}) };
      const [rows, total] = await prisma.$transaction([
        prisma.admissionEnquiry.findMany({ where: filter, orderBy: { createdAt: "desc" }, skip: where.skip, take: where.take, select: ENQUIRY_SELECT }),
        prisma.admissionEnquiry.count({ where: filter }),
      ]);
      return { rows: rows as AdmissionEnquiryRow[], total };
    },

    countApplications: (tenantId: string) => prisma.admissionApplication.count({ where: { tenantId } }),

    findApplicationByNumber: async (tenantId: string, applicationNumber: string): Promise<AdmissionApplicationRow | null> => {
      const r = await prisma.admissionApplication.findUnique({
        where: { tenantId_applicationNumber: { tenantId, applicationNumber } },
        select: APPLICATION_SELECT,
      });
      if (!r) return null;
      return toApplicationRow(r as unknown as Record<string, unknown>, await loadApplicationExtensions(prisma, r.tenantId, r.id));
    },

    findApplicationById: async (id: string): Promise<AdmissionApplicationRow | null> => {
      const r = await prisma.admissionApplication.findUnique({ where: { id }, select: APPLICATION_SELECT });
      if (!r) return null;
      return toApplicationRow(r as unknown as Record<string, unknown>, await loadApplicationExtensions(prisma, r.tenantId, r.id));
    },

    /** SCHEMA GAP 1: the link lives in the application_created audit payload;
     *  resolved with Prisma's MySQL JSON path filter, then the real row loads. */
    findApplicationByEnquiry: async (tenantId: string, enquiryId: string): Promise<AdmissionApplicationRow | null> => {
      const audit = await prisma.auditLog.findFirst({
        where: {
          tenantId, entityType: "AdmissionApplication", action: APPLICATION_CREATED_ACTION,
          afterData: { path: "enquiryId", equals: enquiryId },
        },
        orderBy: { createdAt: "desc" },
      });
      if (!audit?.entityId) return null;
      const r = await prisma.admissionApplication.findUnique({ where: { id: audit.entityId }, select: APPLICATION_SELECT });
      if (!r) return null;
      return toApplicationRow(r as unknown as Record<string, unknown>, await loadApplicationExtensions(prisma, r.tenantId, r.id));
    },

    createApplication: async (data: Omit<AdmissionApplicationRow, "id" | "appliedAt">): Promise<AdmissionApplicationRow> => {
      // Only the real schema columns are persisted; the extension fields ride in
      // the service's application_created audit payload (SCHEMA GAP 1, header).
      const r = await prisma.admissionApplication.create({
        data: {
          tenantId: data.tenantId, schoolId: data.schoolId, applicationNumber: data.applicationNumber,
          firstName: data.firstName, middleName: data.middleName ?? null, lastName: data.lastName,
          dateOfBirth: data.dateOfBirth ?? null, gender: data.gender ?? null,
          educationLevelId: data.educationLevelId, academicYearId: data.academicYearId,
          status: data.status as ApplicationStatus, // widened port type; service creates RECEIVED
          appliedAt: new Date(), decidedAt: data.decidedAt ?? null, decisionNotes: data.decisionNotes ?? null,
          convertedLearnerId: data.convertedLearnerId ?? null,
        },
        select: APPLICATION_SELECT,
      });
      // Hydrate the response from the input so callers see the full port shape.
      return toApplicationRow(r as unknown as Record<string, unknown>, data as unknown as Record<string, unknown>);
    },

    updateApplicationStatus: async (id: string, data: ApplicationStatusUpdate): Promise<void> => {
      await prisma.admissionApplication.update({
        where: { id },
        data: { status: data.status as ApplicationStatus, decidedAt: data.decidedAt, decisionNotes: data.decisionNotes },
      });
    },

    /** SCHEMA GAP 2: CONVERTED is not a schema enum member - the real
     *  convertedLearnerId column is the flag; reads widen the status (mapper).
     *  A single UPDATE is already atomic. */
    updateApplicationConversion: async (id: string, convertedLearnerId: string): Promise<void> => {
      await prisma.admissionApplication.update({ where: { id }, data: { convertedLearnerId } });
    },

    listApplications: async (where: { tenantId: string; status?: string; skip: number; take: number }) => {
      // CONVERTED is derived (SCHEMA GAP 2), so it filters on convertedLearnerId.
      const statusFilter = where.status === "CONVERTED"
        ? { convertedLearnerId: { not: null } }
        : where.status ? { status: where.status as ApplicationStatus } : {};
      const filter = { tenantId: where.tenantId, ...statusFilter };
      const [rows, total] = await prisma.$transaction([
        prisma.admissionApplication.findMany({ where: filter, orderBy: { appliedAt: "desc" }, skip: where.skip, take: where.take, select: APPLICATION_SELECT }),
        prisma.admissionApplication.count({ where: filter }),
      ]);
      const extById = await loadApplicationExtensionMap(prisma, where.tenantId, rows.map((r) => r.id));
      return { rows: rows.map((r) => toApplicationRow(r as unknown as Record<string, unknown>, extById.get(r.id) ?? {})), total };
    },

    createDecision: async (data: Omit<AdmissionDecisionRow, "id">): Promise<AdmissionDecisionRow> => {
      const r = await prisma.admissionDecision.create({
        data: { ...data, decision: data.decision as DecisionStatus },
        select: DECISION_SELECT,
      });
      return r as AdmissionDecisionRow;
    },

    listDecisionsForApplication: async (tenantId: string, applicationId: string): Promise<AdmissionDecisionRow[]> => {
      // Port wants insertion order; the schema has no insertion-order column, so
      // decidedAt asc is the best available order (backdated decisions reorder).
      const rows = await prisma.admissionDecision.findMany({
        where: { tenantId, applicationId },
        select: DECISION_SELECT,
        orderBy: { decidedAt: "asc" },
      });
      return rows as AdmissionDecisionRow[];
    },

    // ── AttendanceDb + AssessmentDb shared "upsertRecord" ────────────────────
    // Same method name, two port signatures: narrowed on the payload key
    // (sessionId → attendance mark; assessmentPeriodId → assessment score).
    upsertRecord: async (data: AttendanceRecordUpsert | UpsertRecordData): Promise<AttendanceRecordRow | AssessmentRecordRow> => {
      if ("sessionId" in data) {
        const r = await prisma.attendanceRecord.upsert({
          where: { tenantId_sessionId_learnerId: { tenantId: data.tenantId, sessionId: data.sessionId, learnerId: data.learnerId } },
          create: { tenantId: data.tenantId, sessionId: data.sessionId, learnerId: data.learnerId, status: data.status, reason: data.reason ?? null },
          update: { status: data.status, reason: data.reason ?? null },
          select: ATTENDANCE_RECORD_SELECT,
        });
        return r as AttendanceRecordRow;
      }
      const where = data.id
        ? { id: data.id } // "Present → update that row" (id hint from the port)
        : { tenantId_learnerId_learningAreaId_assessmentPeriodId: { tenantId: data.tenantId, learnerId: data.learnerId, learningAreaId: data.learningAreaId, assessmentPeriodId: data.assessmentPeriodId } };
      const payload = {
        tenantId: data.tenantId, schoolId: data.schoolId, learnerId: data.learnerId,
        learningAreaId: data.learningAreaId, assessmentPeriodId: data.assessmentPeriodId,
        score: data.score, grade: data.grade, remarks: data.remarks,
        recordedByStaffId: data.recordedByStaffId, recordedAt: data.recordedAt,
      };
      const r = await prisma.assessmentRecord.upsert({ where, create: payload, update: payload, select: ASSESSMENT_RECORD_SELECT });
      return toAssessmentRecordRow(r as unknown as Record<string, unknown>);
    },

    // ── IdentityDb (src/modules/identity/service.ts) ────────────────────────────
    findRole: async (roleId: string): Promise<RoleRow | null> => {
      const r = await prisma.role.findUnique({
        where: { id: roleId },
        select: { id: true, code: true, name: true, description: true, isSystem: true },
      });
      return r as RoleRow | null;
    },

    listRoles: async (): Promise<RoleRow[]> => {
      const rows = await prisma.role.findMany({
        select: { id: true, code: true, name: true, description: true, isSystem: true },
        orderBy: { code: "asc" },
      });
      return rows as RoleRow[];
    },

    findInvitationById: async (id: string): Promise<IdentityInvitationRow | null> => {
      const r = await prisma.invitation.findUnique({ where: { id }, select: INVITATION_SELECT });
      return r as IdentityInvitationRow | null;
    },

    findInvitationByTokenHash: async (tokenHash: string): Promise<IdentityInvitationRow | null> => {
      const r = await prisma.invitation.findUnique({ where: { tokenHash }, select: INVITATION_SELECT });
      return r as IdentityInvitationRow | null;
    },

    findPendingInvitationByEmail: async (tenantId: string, email: string, type: InvitationTypeValue): Promise<IdentityInvitationRow | null> => {
      const r = await prisma.invitation.findFirst({
        where: { tenantId, email, type, status: "PENDING" },
        orderBy: { createdAt: "desc" },
        select: INVITATION_SELECT,
      });
      return r as IdentityInvitationRow | null;
    },

    createInvitation: async (data: { tenantId: string; schoolId?: string | null; type: InvitationTypeValue; email: string; tokenHash: string; roleId?: string | null; status: "PENDING"; invitedByUserId?: string | null; expiresAt: Date }): Promise<IdentityInvitationRow> => {
      const r = await prisma.invitation.create({
        data: {
          tenantId: data.tenantId, schoolId: data.schoolId ?? null, type: data.type,
          email: data.email, tokenHash: data.tokenHash, roleId: data.roleId ?? null,
          status: data.status, invitedByUserId: data.invitedByUserId ?? null, expiresAt: data.expiresAt,
        },
        select: INVITATION_SELECT,
      });
      return r as IdentityInvitationRow;
    },

    markInvitationAccepted: async (id: string, acceptedAt: Date): Promise<void> => {
      await prisma.invitation.update({ where: { id }, data: { status: "ACCEPTED", acceptedAt } });
    },

    markInvitationRevoked: async (id: string, revokedAt: Date): Promise<void> => {
      await prisma.invitation.update({ where: { id }, data: { status: "REVOKED", revokedAt } });
    },

    listInvitations: async (tenantId: string, status?: string): Promise<IdentityInvitationRow[]> => {
      const rows = await prisma.invitation.findMany({
        where: { tenantId, ...(status ? { status: status as never } : {}) },
        select: INVITATION_SELECT,
        orderBy: { createdAt: "desc" },
      });
      return rows as IdentityInvitationRow[];
    },

    findUserByEmail: async (email: string): Promise<IdentityUserRow | null> => {
      const r = await prisma.user.findUnique({ where: { email }, select: USER_SELECT });
      return r as IdentityUserRow | null;
    },

    createUser: async (data: { email: string; fullName: string; status: "ACTIVE"; isPlatformAdmin: boolean; emailVerifiedAt: Date }): Promise<IdentityUserRow> => {
      const r = await prisma.user.create({
        data: { email: data.email, fullName: data.fullName, status: data.status, isPlatformAdmin: data.isPlatformAdmin, emailVerifiedAt: data.emailVerifiedAt },
        select: USER_SELECT,
      });
      return r as IdentityUserRow;
    },

    /** Insert-or-update keyed by the @@unique userId; bumps passwordUpdatedAt on rotate. */
    upsertCredential: async (userId: string, passwordHash: string): Promise<void> => {
      await prisma.userCredential.upsert({
        where: { userId },
        create: { userId, passwordHash },
        update: { passwordHash, passwordUpdatedAt: new Date() },
      });
    },

    findMembershipById: async (id: string): Promise<SchoolMembershipRow | null> => {
      const r = await prisma.schoolMembership.findUnique({ where: { id }, select: MEMBERSHIP_SELECT });
      return r as SchoolMembershipRow | null;
    },

    findMembershipByUserAndTenant: async (userId: string, tenantId: string): Promise<SchoolMembershipRow | null> => {
      const r = await prisma.schoolMembership.findUnique({
        where: { userId_tenantId: { userId, tenantId } },
        select: MEMBERSHIP_SELECT,
      });
      return r as SchoolMembershipRow | null;
    },

    createMembership: async (data: { userId: string; tenantId: string; schoolId?: string | null; status: "ACTIVE"; invitedAt: Date; activatedAt: Date }): Promise<SchoolMembershipRow> => {
      const r = await prisma.schoolMembership.create({
        data: { userId: data.userId, tenantId: data.tenantId, schoolId: data.schoolId ?? null, status: data.status, invitedAt: data.invitedAt, activatedAt: data.activatedAt },
        select: MEMBERSHIP_SELECT,
      });
      return r as SchoolMembershipRow;
    },

    updateMembershipStatus: async (id: string, status: MembershipStatusValue, stamps: { activatedAt?: Date; suspendedAt?: Date; terminatedAt?: Date }): Promise<void> => {
      await prisma.schoolMembership.update({
        where: { id },
        data: {
          status,
          ...(stamps.activatedAt !== undefined ? { activatedAt: stamps.activatedAt } : {}),
          ...(stamps.suspendedAt !== undefined ? { suspendedAt: stamps.suspendedAt } : {}),
          ...(stamps.terminatedAt !== undefined ? { terminatedAt: stamps.terminatedAt } : {}),
        },
      });
    },

    /** ACTIVE memberships whose roles include SCHOOL_OWNER (last-owner guard input). */
    countActiveOwnerMemberships: (tenantId: string) =>
      prisma.schoolMembership.count({
        where: { tenantId, status: "ACTIVE", roles: { some: { role: { code: "SCHOOL_OWNER" } } } },
      }),

    listMemberships: async (where: { tenantId: string; status?: string; skip: number; take: number }) => {
      const filter = { tenantId: where.tenantId, ...(where.status ? { status: where.status as MembershipStatusValue } : {}) };
      const listSelect = {
        id: true, userId: true, tenantId: true, schoolId: true, status: true,
        invitedAt: true, activatedAt: true, suspendedAt: true, terminatedAt: true,
        user: { select: { id: true, email: true, fullName: true, status: true } },
        roles: { select: { role: { select: { code: true } } } },
      } as const;
      const [rows, total] = await prisma.$transaction([
        prisma.schoolMembership.findMany({ where: filter, orderBy: { invitedAt: "desc" }, skip: where.skip, take: where.take, select: listSelect }),
        prisma.schoolMembership.count({ where: filter }),
      ]);
      const mapped: MembershipListRow[] = rows.map((r) => ({
        id: r.id, userId: r.userId, tenantId: r.tenantId, schoolId: r.schoolId, status: r.status,
        invitedAt: r.invitedAt, activatedAt: r.activatedAt, suspendedAt: r.suspendedAt, terminatedAt: r.terminatedAt,
        user: r.user, roleCodes: r.roles.map((x) => x.role.code),
      }));
      return { rows: mapped, total };
    },

    findMembershipRole: async (membershipId: string, roleId: string): Promise<MembershipRoleRow | null> => {
      const r = await prisma.membershipRole.findUnique({
        where: { membershipId_roleId: { membershipId, roleId } },
        select: { id: true, membershipId: true, roleId: true },
      });
      return r as MembershipRoleRow | null;
    },

    createMembershipRole: async (membershipId: string, roleId: string): Promise<void> => {
      await prisma.membershipRole.create({ data: { membershipId, roleId } });
    },

    deleteMembershipRole: async (membershipId: string, roleId: string): Promise<void> => {
      await prisma.membershipRole.delete({ where: { membershipId_roleId: { membershipId, roleId } } });
    },

    listMembershipRoleCodes: async (membershipId: string): Promise<string[]> => {
      const rows = await prisma.membershipRole.findMany({
        where: { membershipId },
        select: { role: { select: { code: true } } },
        orderBy: { roleId: "asc" },
      });
      return rows.map((r) => r.role.code);
    },

    listAudit: async (where: { tenantId: string; entityType?: string; actorUserId?: string; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.entityType ? { entityType: where.entityType } : {}),
        ...(where.actorUserId ? { actorUserId: where.actorUserId } : {}),
      };
      const auditSelect = {
        id: true, tenantId: true, actorUserId: true, action: true, entityType: true,
        entityId: true, beforeData: true, afterData: true, ipAddress: true, userAgent: true, createdAt: true,
      } as const;
      const [rows, total] = await prisma.$transaction([
        prisma.auditLog.findMany({ where: filter, orderBy: { createdAt: "desc" }, skip: where.skip, take: where.take, select: auditSelect }),
        prisma.auditLog.count({ where: filter }),
      ]);
      return { rows: rows as AuditLogRow[], total };
    },

    // ── PlatformReader (src/modules/platform/context.ts) ──────────────────────
    findPlatformUser: async (userId: string) => {
      const r = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, isPlatformAdmin: true, status: true } });
      return r ?? null;
    },

    // ── PlatformDb (src/modules/platform/service.ts) ─────────────────────────
    findTenantBySlug: async (slug: string): Promise<TenantRow | null> => {
      const r = await prisma.tenant.findUnique({ where: { slug }, select: PLATFORM_TENANT_SELECT });
      return r as TenantRow | null;
    },

    findTenantByDomain: async (domain: string): Promise<TenantDomainRow | null> => {
      const r = await prisma.tenantDomain.findUnique({ where: { domain }, select: TENANT_DOMAIN_SELECT });
      return r as TenantDomainRow | null;
    },

    /** ATOMIC (header §1): all five inserts plus the final tenant activation
     *  (PROVISIONING → ACTIVE + provisionedAt) in one interactive transaction. */
    provisionTenantData: async (payload: ProvisionPayload): Promise<ProvisionResult> => {
      return prisma.$transaction(async (tx) => {
        const tenant = await tx.tenant.create({ data: payload.tenant });
        const domain = await tx.tenantDomain.create({ data: { tenantId: tenant.id, ...payload.domain } });
        const school = await tx.school.create({ data: { tenantId: tenant.id, ...payload.school } });
        const campus = await tx.campus.create({ data: { tenantId: tenant.id, schoolId: school.id, ...payload.campus } });
        const subscription = await tx.subscription.create({ data: { tenantId: tenant.id, ...payload.subscription } });
        const activeTenant = await tx.tenant.update({ where: { id: tenant.id }, data: { status: "ACTIVE", provisionedAt: new Date() } });
        return {
          tenant: activeTenant as unknown as TenantRow,
          domain: domain as unknown as TenantDomainRow,
          school: school as unknown as SchoolRow,
          campus: campus as unknown as CampusRow,
          subscription: subscription as unknown as SubscriptionRow,
        };
      });
    },

    listTenants: async (where: { status?: string; search?: string; skip: number; take: number }) => {
      const filter = {
        ...(where.status ? { status: where.status as TenantStatus } : {}),
        ...(where.search ? { OR: [{ name: { contains: where.search } }, { slug: { contains: where.search } }] } : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.tenant.findMany({ where: filter, orderBy: { createdAt: "desc" }, skip: where.skip, take: where.take, select: PLATFORM_TENANT_SELECT }),
        prisma.tenant.count({ where: filter }),
      ]);
      return { rows: rows as TenantRow[], total };
    },

    /** Console overview: domains, schools, subscription and row counts. */
    getTenantOverview: async (tenantId: string): Promise<TenantOverview | null> => {
      const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        include: { domains: true, schools: true, subscriptions: true, memberships: { select: { id: true } } },
      });
      if (!tenant) return null;
      const learnerCount = await prisma.learner.count({ where: { tenantId } });
      return {
        tenant: tenant as unknown as TenantRow,
        domains: tenant.domains as unknown as TenantDomainRow[],
        schools: tenant.schools as unknown as SchoolRow[],
        subscription: (tenant.subscriptions[0] ?? null) as unknown as SubscriptionRow | null,
        membershipCount: tenant.memberships.length,
        learnerCount,
      };
    },

    findTenantById: async (id: string): Promise<TenantRow | null> => {
      const r = await prisma.tenant.findUnique({ where: { id }, select: PLATFORM_TENANT_SELECT });
      return r as TenantRow | null;
    },

    updateTenantStatus: async (id: string, status: TenantStatus): Promise<void> => {
      await prisma.tenant.update({ where: { id }, data: { status } });
    },

    /** Platform audit (AuditLog.tenantId nullable; null = platform-wide entry). */
    writePlatformAudit: async (entry: PlatformAuditEntry): Promise<void> => {
      await prisma.auditLog.create({
        data: {
          tenantId: entry.tenantId,
          actorUserId: entry.actorUserId ?? null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId ?? null,
          beforeData: jsonCol(entry.beforeData),
          afterData: jsonCol(entry.afterData),
          ipAddress: entry.ipAddress ?? null,
          userAgent: entry.userAgent ?? null,
        },
      });
    },
  };

  // New-module ports (billing M-Pesa/Paystack flows, password reset, CSV
  // import, notifications, report cards, parent portal, exports) live in
  // adapter-extensions.ts; spread them in so the singleton keeps satisfying
  // every port interface.
  const extensions = buildAdapterExtensions(prisma);
  return { ...adapter, ...extensions } as unknown as SchoolManSysPrismaAdapter;
}

/**
 * Every method name implemented on the adapter object - consumed by the parity
 * checker (string-based) and usable for smoke tests. The checker asserts that
 * each port interface's methods appear here.
 */
export const ADAPTER_METHODS = [
  // MembershipReader
  "findTenant", "findActiveSchool", "findMembership", "listRoleCodes", "listPermissionCodes",
  // LearnersDb
  "findClassGroup", "findLearnerById", "findLearnerByAdmission", "countLearners", "listLearners",
  "createLearner", "updateLearnerStatus", "createEnrolment", "withdrawEnrolments", "findGuardian",
  "createGuardian", "createGuardianLink", "createIdentifier",
  // AttendanceDb
  "findSessionById", "findSessionByClassAndDate", "createSession", "updateSessionStatus",
  "listEnrolledLearnerIds", "upsertRecord", "findRecordById", "updateRecord", "listSessions",
  "aggregateReport", "listRecordsForSession",
  // AssessmentDb
  "findTerm", "findPeriodById", "findPeriodByTermAndName", "createPeriod", "updatePeriodStatus",
  "findEnrolmentForLearnerInYear", "findLearningArea", "findRecord", "listRecordsForClass",
  "listRecordsForLearner", "listPeriods",
  // SchoolStructureDb
  "findAcademicYearById", "findAcademicYearByCode", "createAcademicYear", "clearCurrentYearFlags",
  "setCurrentYearFlag", "findTermById", "findTermByCode", "createTerm", "clearCurrentTermFlags",
  "setCurrentTermFlag", "findEducationLevel", "findEducationLevelByCode", "createEducationLevel",
  "findClassGroupById", "findClassGroupByName", "createClassGroup", "findLearningAreaById",
  "findLearningAreaByCode", "createLearningArea", "findStaff", "findTimetableSlotById",
  "findOverlappingSlots", "createTimetableSlot", "updateTimetableSlot", "listTimetableSlots",
  "listTerms", "listClassGroups", "listLearningAreas", "listAcademicYears", "listEducationLevels",
  // FeesDb
  "findFeeCategoryByCode", "findFeeCategoryById", "findStructureByName", "findStructureById",
  "listItemsForStructure", "listAssignmentsForLearner", "listStructures", "listAssignments",
  "createFeeCategory", "createFeeStructure", "createStructureItem", "updateStructureTotal",
  "createFeeAssignment", "findAssignmentById", "updateAssignmentStatus", "listFeeCategories",
  // BillingDb
  "listChargeLines", "findInvoiceById", "findInvoiceByNumber", "countInvoices", "listInvoices",
  "createInvoice", "createInvoiceItems", "updateInvoiceStatusAndPaid", "findPaymentById",
  "findPaymentByReference", "countPayments", "listPayments", "createPayment", "updatePaymentStatus",
  "listAllocationsForPayment", "createAllocation", "countAllocationsForInvoice",
  "findReceiptByPaymentId", "findReceiptByNumber", "countReceipts", "listReceipts", "createReceipt",
  // AdmissionsDbPort
  "createEnquiry", "findEnquiryById", "updateEnquiryStatus", "listEnquiries", "countApplications",
  "findApplicationByNumber", "findApplicationById", "findApplicationByEnquiry", "createApplication",
  "updateApplicationStatus", "updateApplicationConversion", "listApplications", "createDecision",
  "listDecisionsForApplication",
  // IdentityDb (src/modules/identity/service.ts)
  "findRole", "listRoles", "findInvitationById", "findInvitationByTokenHash", "findPendingInvitationByEmail",
  "createInvitation", "markInvitationAccepted", "markInvitationRevoked", "findUserByEmail",
  "createUser", "upsertCredential", "findMembershipById", "findMembershipByUserAndTenant",
  "createMembership", "updateMembershipStatus", "countActiveOwnerMemberships", "listMemberships",
  "findMembershipRole", "createMembershipRole", "deleteMembershipRole", "listMembershipRoleCodes",
  "listAudit", "listInvitations",
  // PlatformReader (src/modules/platform/context.ts)
  "findPlatformUser",
  // PlatformDb (src/modules/platform/service.ts)
  "findTenantBySlug", "findTenantByDomain", "provisionTenantData", "listTenants",
  "getTenantOverview", "findTenantById", "updateTenantStatus", "writePlatformAudit",
  // Shared
  "writeAudit",
  // New-module extensions (adapter-extensions.ts)
  "findPaymentByCheckoutRequestId", "updatePaymentMpesaIds", "findPaymentByBankReference", "updatePaymentBankReference",
  "findUserById", "createPasswordResetToken", "findPasswordResetTokenByHash", "markPasswordResetTokenUsed",
  "findUserCredentialByUserId", "updateCredentialPassword",
  "findGuardianByPhone",
  "createNotification", "listNotifications", "listActiveGuardiansForLearner",
  "listRecordsForLearnerTerm", "listGradingBands", "replaceGradingBands",
  "findGuardiansByUserId", "findGuardianLink", "listLearnersForGuardian", "listInvoicesForLearner",
  "listPaymentsForLearner", "listAttendanceForLearner", "listTermsForSchoolYear", "listGradingBandsForLearner",
  "listEnrolmentsForClass", "listEnrolmentsForSchool", "findSchoolById",
] as const;
