/**
 * SchoolManSys - Prisma adapter extensions for the new modules (billing
 * M-Pesa/Paystack flows, password reset, CSV import, notifications, report
 * cards, parent portal, exports). Kept in a separate file so the 167-method
 * core adapter stays readable; buildPrismaAdapter spreads these in and
 * ADAPTER_METHODS lists their names for the parity check.
 */
import type { PrismaClient } from "@prisma/client";

/** Every method below is appended to the singleton adapter object. */
export const ADAPTER_EXTENSION_METHODS = [
  // Billing flows (M-Pesa + Paystack)
  "findPaymentByCheckoutRequestId", "updatePaymentMpesaIds", "findPaymentByBankReference", "updatePaymentBankReference",
  // Password reset
  "findUserById", "createPasswordResetToken", "findPasswordResetTokenByHash", "markPasswordResetTokenUsed",
  "findUserCredentialByUserId", "updateCredentialPassword",
  // Learner CSV import
  "findGuardianByPhone",
  // Notifications
  "createNotification", "listNotifications", "listActiveGuardiansForLearner",
  // Report cards + grading bands
  "listRecordsForLearnerTerm", "listGradingBands", "replaceGradingBands",
  // Parent portal
  "findGuardiansByUserId", "findGuardianLink", "listLearnersForGuardian", "listInvoicesForLearner",
  "listPaymentsForLearner", "listAttendanceForLearner", "listTermsForSchoolYear", "listGradingBandsForLearner",
  // Exports
  "listEnrolmentsForClass", "listEnrolmentsForSchool", "findSchoolById",
] as const;

export function buildAdapterExtensions(prisma: PrismaClient) {
  return {
    // ── Billing flows ────────────────────────────────────────────────────────
    findPaymentByCheckoutRequestId: async (checkoutRequestId: string) => {
      const row = await prisma.payment.findFirst({ where: { mpesaCheckoutRequestId: checkoutRequestId } });
      return row ? ({ ...row, amount: Number(row.amount) } as unknown as import("../modules/billing/service.ts").PaymentRow) : null;
    },
    updatePaymentMpesaIds: async (
      id: string,
      ids: { mpesaCheckoutRequestId?: string; mpesaPhoneNumber?: string; mpesaReceiptNumber?: string },
    ) => {
      await prisma.payment.update({ where: { id }, data: ids });
    },
    findPaymentByBankReference: async (bankReference: string) => {
      const row = await prisma.payment.findFirst({ where: { bankReference } });
      return row ? ({ ...row, amount: Number(row.amount) } as unknown as import("../modules/billing/service.ts").PaymentRow) : null;
    },
    updatePaymentBankReference: async (id: string, bankReference: string) => {
      await prisma.payment.update({ where: { id }, data: { bankReference } });
    },

    // ── Password reset ───────────────────────────────────────────────────────
    // User has no direct tenantId; derive it from the first membership.
    findUserById: async (id: string) => {
      const user = await prisma.user.findUnique({
        where: { id },
        select: { id: true, email: true, fullName: true, status: true, memberships: { select: { tenantId: true }, take: 1 } },
      });
      if (!user) return null;
      return { id: user.id, tenantId: user.memberships[0]?.tenantId ?? null, email: user.email, fullName: user.fullName, status: user.status as string };
    },
    createPasswordResetToken: async (data: { tenantId: string; userId: string; tokenHash: string; expiresAt: Date }) =>
      prisma.passwordResetToken.create({ data }),
    findPasswordResetTokenByHash: async (tokenHash: string) =>
      prisma.passwordResetToken.findUnique({ where: { tokenHash } }),
    markPasswordResetTokenUsed: async (id: string, usedAt: Date) => {
      await prisma.passwordResetToken.update({ where: { id }, data: { usedAt } });
    },
    findUserCredentialByUserId: async (userId: string) =>
      prisma.userCredential.findUnique({ where: { userId }, select: { userId: true, passwordHash: true } }),
    updateCredentialPassword: async (userId: string, passwordHash: string) => {
      await prisma.userCredential.update({
        where: { userId },
        data: { passwordHash, passwordUpdatedAt: new Date() },
      });
    },

    // ── Learner CSV import ───────────────────────────────────────────────────
    findGuardianByPhone: async (tenantId: string, phoneNumber: string) =>
      prisma.guardian.findFirst({
        where: { tenantId, phoneNumber },
        select: { id: true, firstName: true, lastName: true, phoneNumber: true },
      }),

    // ── Notifications ────────────────────────────────────────────────────────
    createNotification: async (data: {
      tenantId: string; schoolId: string; channel: string; template: string;
      recipientPhone: string; recipientName?: string | null; learnerId?: string | null;
      guardianId?: string | null; body: string; status: string; providerId?: string | null;
      error?: string | null; sentAt?: Date | null;
    }) =>
      prisma.notificationLedger.create({
        data: {
          tenantId: data.tenantId, schoolId: data.schoolId,
          channel: data.channel as "SMS" | "WHATSAPP", template: data.template,
          recipientPhone: data.recipientPhone, recipientName: data.recipientName ?? null,
          learnerId: data.learnerId ?? null, guardianId: data.guardianId ?? null,
          body: data.body, status: data.status as "QUEUED" | "SENT" | "FAILED",
          providerId: data.providerId ?? null, error: data.error ?? null, sentAt: data.sentAt ?? null,
        },
      }),
    listNotifications: async (where: { tenantId: string; template?: string; status?: string; learnerId?: string; skip: number; take: number }) => {
      const filter = {
        tenantId: where.tenantId,
        ...(where.template ? { template: where.template } : {}),
        ...(where.status ? { status: where.status as "QUEUED" | "SENT" | "FAILED" } : {}),
        ...(where.learnerId ? { learnerId: where.learnerId } : {}),
      };
      const [rows, total] = await prisma.$transaction([
        prisma.notificationLedger.findMany({ where: filter, orderBy: { createdAt: "desc" }, skip: where.skip, take: where.take }),
        prisma.notificationLedger.count({ where: filter }),
      ]);
      return { rows, total };
    },
    listActiveGuardiansForLearner: async (tenantId: string, learnerId: string) => {
      const links = await prisma.guardianLink.findMany({
        where: { tenantId, learnerId, status: "ACTIVE" },
        select: { guardian: { select: { id: true, firstName: true, lastName: true, phoneNumber: true, smsOptOut: true, status: true } } },
        orderBy: { isPrimaryContact: "desc" },
      });
      return links
        .map((l) => l.guardian)
        .filter((g) => g.status === "ACTIVE")
        .map((g) => ({ id: g.id, firstName: g.firstName, lastName: g.lastName, phoneNumber: g.phoneNumber, smsOptOut: g.smsOptOut }));
    },

    // ── Report cards + grading bands ─────────────────────────────────────────
    listRecordsForLearnerTerm: async (tenantId: string, learnerId: string, termId: string) => {
      const periods = await prisma.assessmentPeriod.findMany({ where: { tenantId, termId }, select: { id: true, name: true } });
      const periodById = new Map(periods.map((p) => [p.id, p.name]));
      const records = await prisma.assessmentRecord.findMany({
        where: { tenantId, learnerId, assessmentPeriodId: { in: periods.map((p) => p.id) } },
        select: {
          learningAreaId: true, assessmentPeriodId: true, score: true, grade: true, remarks: true, recordedAt: true,
          learningArea: { select: { name: true } },
        },
        orderBy: { recordedAt: "asc" },
      });
      return records
        .filter((r) => periodById.has(r.assessmentPeriodId))
        .map((r) => ({
          learningAreaId: r.learningAreaId,
          learningAreaName: r.learningArea.name,
          assessmentPeriodId: r.assessmentPeriodId,
          periodName: periodById.get(r.assessmentPeriodId)!,
          score: r.score === null ? null : Number(r.score),
          grade: r.grade ?? null,
          remarks: r.remarks ?? null,
          recordedAt: r.recordedAt,
        }));
    },
    listGradingBands: async (tenantId: string, schoolId: string) => {
      const rows = await prisma.gradingBand.findMany({
        where: { tenantId, schoolId },
        orderBy: { sortOrder: "asc" },
      });
      return rows.map((b) => ({ ...b, minScore: Number(b.minScore), maxScore: Number(b.maxScore) }));
    },
    replaceGradingBands: async (
      tenantId: string,
      schoolId: string,
      bands: Array<{ code: string; label: string; minScore: number; maxScore: number; sortOrder: number }>,
    ) => {
      await prisma.$transaction([
        prisma.gradingBand.deleteMany({ where: { tenantId, schoolId } }),
        prisma.gradingBand.createMany({
          data: bands.map((b) => ({
            tenantId, schoolId, code: b.code, label: b.label,
            minScore: b.minScore, maxScore: b.maxScore, sortOrder: b.sortOrder,
          })),
        }),
      ]);
    },

    // ── Parent portal ────────────────────────────────────────────────────────
    findGuardiansByUserId: async (userId: string) =>
      prisma.guardian.findMany({
        where: { userId, status: "ACTIVE" },
        select: { id: true, tenantId: true, schoolId: true, firstName: true, lastName: true, phoneNumber: true },
      }),
    findGuardianLink: async (tenantId: string, guardianId: string, learnerId: string) =>
      prisma.guardianLink.findFirst({
        where: { tenantId, guardianId, learnerId, status: "ACTIVE" },
        select: { id: true },
      }),
    listLearnersForGuardian: async (tenantId: string, guardianId: string) => {
      const links = await prisma.guardianLink.findMany({
        where: { tenantId, guardianId, status: "ACTIVE" },
        select: {
          learner: {
            select: {
              id: true, admissionNumber: true, firstName: true, middleName: true, lastName: true, status: true,
              enrolments: { select: { classGroup: { select: { name: true } } }, take: 1, orderBy: { enrolmentDate: "desc" } },
            },
          },
        },
        orderBy: { id: "asc" },
      });
      return links.map((l) => ({
        id: l.learner.id,
        admissionNumber: l.learner.admissionNumber,
        firstName: l.learner.firstName,
        middleName: l.learner.middleName,
        lastName: l.learner.lastName,
        status: l.learner.status,
        classGroupName: l.learner.enrolments[0]?.classGroup.name ?? null,
      }));
    },
    listInvoicesForLearner: async (tenantId: string, learnerId: string) => {
      const rows = await prisma.invoice.findMany({
        where: { tenantId, learnerId },
        orderBy: { issueDate: "desc" },
        select: { id: true, invoiceNumber: true, issueDate: true, totalAmount: true, amountPaid: true, status: true, dueDate: true, term: { select: { name: true } } },
      });
      return rows.map((i) => ({
        id: i.id, invoiceNumber: i.invoiceNumber, totalAmount: Number(i.totalAmount), amountPaid: Number(i.amountPaid),
        status: i.status, dueDate: i.dueDate, issueDate: i.issueDate, termName: i.term.name,
      }));
    },
    listPaymentsForLearner: async (tenantId: string, learnerId: string) => {
      const rows = await prisma.payment.findMany({
        where: { tenantId, learnerId },
        orderBy: { createdAt: "desc" },
        select: { id: true, reference: true, amount: true, status: true, method: true, paidAt: true },
      });
      return rows.map((r) => ({ ...r, amount: Number(r.amount) }));
    },
    listAttendanceForLearner: async (tenantId: string, learnerId: string, take: number) => {
      const rows = await prisma.attendanceRecord.findMany({
        where: { tenantId, learnerId },
        orderBy: { session: { sessionDate: "desc" } },
        take,
        select: { id: true, status: true, reason: true, session: { select: { sessionDate: true } } },
      });
      return rows.map((r) => ({ id: r.id, status: r.status, remarks: r.reason ?? null, sessionDate: r.session.sessionDate }));
    },
    listTermsForSchoolYear: async (tenantId: string, academicYearId: string) =>
      prisma.academicTerm.findMany({
        where: { tenantId, academicYearId },
        orderBy: { startDate: "asc" },
        select: { id: true, name: true, code: true, isCurrent: true },
      }),
    listGradingBandsForLearner: async (tenantId: string, learnerId: string) => {
      const learner = await prisma.learner.findUnique({ where: { id: learnerId }, select: { tenantId: true, schoolId: true } });
      if (!learner) return [];
      const rows = await prisma.gradingBand.findMany({
        where: { tenantId: learner.tenantId, schoolId: learner.schoolId },
        orderBy: { sortOrder: "asc" },
      });
      return rows.map((b) => ({ code: b.code, label: b.label, minScore: Number(b.minScore), maxScore: Number(b.maxScore), sortOrder: b.sortOrder }));
    },

    // ── Exports ──────────────────────────────────────────────────────────────
    listEnrolmentsForClass: async (tenantId: string, classGroupId: string) => {
      const rows = await prisma.learnerEnrolment.findMany({
        where: { tenantId, classGroupId, status: "ACTIVE" },
        orderBy: { enrolmentDate: "asc" },
        select: {
          learner: {
            select: {
              id: true, admissionNumber: true, firstName: true, middleName: true, lastName: true,
              gender: true, dateOfBirth: true, status: true,
            },
          },
          enrolmentDate: true, status: true,
        },
      });
      return rows.map((r) => ({ ...r.learner, learnerId: r.learner.id, enrolmentDate: r.enrolmentDate, status: r.learner.status }));
    },
    listEnrolmentsForSchool: async (tenantId: string, schoolId: string) => {
      // Enrolments joined with learner, level and class names; primary guardian
      // phone comes from the learner's primary guardian link when present.
      const list = await prisma.learnerEnrolment.findMany({
        where: { tenantId, schoolId, status: "ACTIVE" },
        orderBy: { enrolmentDate: "asc" },
        select: {
          learner: {
            select: {
              admissionNumber: true, firstName: true, middleName: true, lastName: true,
              gender: true, dateOfBirth: true, status: true,
              guardianLinks: { where: { isPrimaryContact: true, status: "ACTIVE" }, select: { guardian: { select: { phoneNumber: true } } }, take: 1 },
            },
          },
          classGroup: { select: { name: true, educationLevel: { select: { name: true } } } },
        },
      });
      return list.map((r) => ({
        admissionNumber: r.learner.admissionNumber,
        firstName: r.learner.firstName,
        middleName: r.learner.middleName,
        lastName: r.learner.lastName,
        gender: r.learner.gender,
        dateOfBirth: r.learner.dateOfBirth,
        status: r.learner.status,
        levelName: r.classGroup.educationLevel?.name ?? null,
        className: r.classGroup.name,
        guardianPhone: r.learner.guardianLinks[0]?.guardian.phoneNumber ?? null,
      }));
    },
    findSchoolById: async (tenantId: string, schoolId: string) =>
      prisma.school.findFirst({
        where: { id: schoolId, tenantId },
        select: { id: true, name: true, moeRegistrationNumber: true, county: true },
      }),
  };
}

export type AdapterExtensions = ReturnType<typeof buildAdapterExtensions>;
