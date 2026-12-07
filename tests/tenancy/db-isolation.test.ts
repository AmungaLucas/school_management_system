/**
 * SchoolManSys - Tenancy gate suite (Phase 2 acceptance gate, data layer).
 *
 * Verifies the ownership model of Document 03 Section 2.7 as enforced by
 * prisma/schema.prisma:
 *   - Composite school foreign keys reject cross-tenant school references
 *   - School-issued business numbers are unique per tenant, not globally
 *   - Relationship tables cannot double-link the same pair
 *
 * Run in the app repository (requires a reachable MySQL with migrations applied):
 *   npm i -D vitest
 *   npx vitest run tests/tenancy
 *
 * The suite creates two tenants (ISOLATION-A / ISOLATION-B) and removes all
 * their data in afterAll. It never touches data outside its own fixtures.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PrismaClient, Prisma } from "@prisma/client";

const prisma = new PrismaClient();

const FLAG_A = "ISOLATION-A";
const FLAG_B = "ISOLATION-B";

interface Fixture {
  tenantAId: string; schoolAId: string;
  tenantBId: string; schoolBId: string;
  yearAId: string; termAId: string;
  levelAId: string; classAId: string;
}

let fx: Fixture;

async function createIsolationPair(): Promise<Fixture> {
  const tenantA = await prisma.tenant.create({ data: { name: FLAG_A, slug: "isol-a", status: "ACTIVE" } });
  const tenantB = await prisma.tenant.create({ data: { name: FLAG_B, slug: "isol-b", status: "ACTIVE" } });
  const schoolA = await prisma.school.create({ data: { tenantId: tenantA.id, name: "School A" } });
  const schoolB = await prisma.school.create({ data: { tenantId: tenantB.id, name: "School B" } });
  const yearA = await prisma.academicYear.create({
    data: {
      tenantId: tenantA.id, schoolId: schoolA.id, code: "T-ISO", name: "Isolation Year",
      startDate: new Date("2026-01-06"), endDate: new Date("2026-11-28"), status: "ACTIVE",
    },
  });
  const termA = await prisma.academicTerm.create({
    data: {
      tenantId: tenantA.id, schoolId: schoolA.id, academicYearId: yearA.id,
      code: "T-ISO-1", name: "Isolation Term",
      startDate: new Date("2026-01-06"), endDate: new Date("2026-04-04"), status: "ACTIVE",
    },
  });
  const levelA = await prisma.educationLevel.create({
    data: { tenantId: tenantA.id, schoolId: schoolA.id, code: "ISO-G4", name: "Isolation Grade 4", sequence: 99 },
  });
  const classA = await prisma.classGroup.create({
    data: {
      tenantId: tenantA.id, schoolId: schoolA.id, academicYearId: yearA.id,
      educationLevelId: levelA.id, name: "Grade 4 - Isolation",
    },
  });
  return {
    tenantAId: tenantA.id, schoolAId: schoolA.id,
    tenantBId: tenantB.id, schoolBId: schoolB.id,
    yearAId: yearA.id, termAId: termA.id, levelAId: levelA.id, classAId: classA.id,
  };
}

async function purgeIsolationPair(f: Fixture): Promise<void> {
  // Children first - order mirrors the foreign key graph.
  await prisma.paymentAllocation.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.invoiceItem.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.invoice.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.payment.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.receipt.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learnerFeeAssignment.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.feeStructureItem.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.feeStructure.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.feeCategory.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.attendanceRecord.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.attendanceSession.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.assessmentRecord.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.assessmentPeriod.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.timetableSlot.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learnerEnrolment.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.staffAssignment.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.emergencyContact.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.guardianLink.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learnerCustomFieldValue.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learnerCustomFieldDefinition.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learnerIdentifier.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.guardian.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.staff.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learner.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.classGroup.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.learningArea.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.educationLevel.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.academicTerm.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.academicYear.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.campus.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.school.deleteMany({ where: { tenantId: { in: [f.tenantAId, f.tenantBId] } } });
  await prisma.tenant.deleteMany({ where: { id: { in: [f.tenantAId, f.tenantBId] } } });
}

function isForeignKeyError(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2003";
}

function isUniqueConstraintError(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

beforeAll(async () => {
  fx = await createIsolationPair();
});

afterAll(async () => {
  await purgeIsolationPair(fx);
  await prisma.$disconnect();
});

describe("composite school foreign keys (ownership rule R2)", () => {
  it("rejects a learner whose school belongs to a different tenant", async () => {
    // schoolB is owned by tenantB - creating it under tenantA must fail.
    await expect(prisma.learner.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolBId,
        admissionNumber: "X-TENANT-MIX", firstName: "Mix", lastName: "Tenant",
      },
    })).rejects.toSatisfy(isForeignKeyError);
    const leaked = await prisma.learner.findFirst({ where: { admissionNumber: "X-TENANT-MIX" } });
    expect(leaked).toBeNull();
  });

  it("rejects a class whose school belongs to a different tenant", async () => {
    await expect(prisma.classGroup.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolBId,
        academicYearId: fx.yearAId, educationLevelId: fx.levelAId,
        name: "Cross Tenant Class",
      },
    })).rejects.toSatisfy(isForeignKeyError);
  });

  it("rejects an invoice whose school belongs to a different tenant", async () => {
    const learner = await prisma.learner.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolAId,
        admissionNumber: "ISO-0001", firstName: "Ada", lastName: "Learner",
      },
    });
    await expect(prisma.invoice.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolBId,
        invoiceNumber: "INV-ISO-0001", learnerId: learner.id, termId: fx.termAId,
        issueDate: new Date(), dueDate: new Date(),
        totalAmount: new Prisma.Decimal(12000), amountPaid: new Prisma.Decimal(0),
      },
    })).rejects.toSatisfy(isForeignKeyError);
  });
});

describe("tenant-scoped uniqueness (ownership rule R3)", () => {
  it("rejects a duplicate admission number within one tenant", async () => {
    await prisma.learner.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolAId,
        admissionNumber: "ISO-DUP", firstName: "First", lastName: "Same",
      },
    });
    await expect(prisma.learner.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolAId,
        admissionNumber: "ISO-DUP", firstName: "Second", lastName: "Same",
      },
    })).rejects.toSatisfy(isUniqueConstraintError);
  });

  it("allows the same admission number in a different tenant", async () => {
    const other = await prisma.learner.create({
      data: {
        tenantId: fx.tenantBId, schoolId: fx.schoolBId,
        admissionNumber: "ISO-DUP", firstName: "Other", lastName: "Tenant",
      },
    });
    expect(other.tenantId).toBe(fx.tenantBId);
  });

  it("scopes invoice numbers per tenant", async () => {
    const learnerA = await prisma.learner.findFirstOrThrow({ where: { tenantId: fx.tenantAId, admissionNumber: "ISO-DUP" } });
    await prisma.invoice.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolAId,
        invoiceNumber: "INV-ISO-DUP", learnerId: learnerA.id, termId: fx.termAId,
        issueDate: new Date(), dueDate: new Date(),
        totalAmount: new Prisma.Decimal(9000), amountPaid: new Prisma.Decimal(0),
      },
    });
    // Same number inside tenantA again -> rejected.
    await expect(prisma.invoice.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolAId,
        invoiceNumber: "INV-ISO-DUP", learnerId: learnerA.id, termId: fx.termAId,
        issueDate: new Date(), dueDate: new Date(),
        totalAmount: new Prisma.Decimal(1), amountPaid: new Prisma.Decimal(0),
      },
    })).rejects.toSatisfy(isUniqueConstraintError);
    // Same number inside tenantB -> allowed.
    const learnerB = await prisma.learner.findFirstOrThrow({ where: { tenantId: fx.tenantBId, admissionNumber: "ISO-DUP" } });
    await prisma.academicYear.create({
      data: {
        tenantId: fx.tenantBId, schoolId: fx.schoolBId, code: "T-ISO-B", name: "Isolation Year B",
        startDate: new Date("2026-01-06"), endDate: new Date("2026-11-28"), status: "ACTIVE",
      },
    });
    const yearB = await prisma.academicYear.findFirstOrThrow({ where: { tenantId: fx.tenantBId, code: "T-ISO-B" } });
    const termB = await prisma.academicTerm.create({
      data: {
        tenantId: fx.tenantBId, schoolId: fx.schoolBId, academicYearId: yearB.id,
        code: "T-ISO-B-1", name: "Isolation Term B",
        startDate: new Date("2026-01-06"), endDate: new Date("2026-04-04"), status: "ACTIVE",
      },
    });
    const invoiceB = await prisma.invoice.create({
      data: {
        tenantId: fx.tenantBId, schoolId: fx.schoolBId,
        invoiceNumber: "INV-ISO-DUP", learnerId: learnerB.id, termId: termB.id,
        issueDate: new Date(), dueDate: new Date(),
        totalAmount: new Prisma.Decimal(1), amountPaid: new Prisma.Decimal(0),
      },
    });
    expect(invoiceB.tenantId).toBe(fx.tenantBId);
  });
});

describe("relationship table integrity", () => {
  it("rejects a duplicate guardian link for the same learner and guardian", async () => {
    const learner = await prisma.learner.findFirstOrThrow({ where: { tenantId: fx.tenantAId, admissionNumber: "ISO-0001" } });
    const guardian = await prisma.guardian.create({
      data: {
        tenantId: fx.tenantAId, schoolId: fx.schoolAId,
        firstName: "Grace", lastName: "Guardian", phoneNumber: "+254700000001",
      },
    });
    await prisma.guardianLink.create({
      data: { tenantId: fx.tenantAId, learnerId: learner.id, guardianId: guardian.id, relationship: "MOTHER" },
    });
    await expect(prisma.guardianLink.create({
      data: { tenantId: fx.tenantAId, learnerId: learner.id, guardianId: guardian.id, relationship: "GUARDIAN" },
    })).rejects.toSatisfy(isUniqueConstraintError);
  });

  it("rejects a duplicate attendance record for the same session and learner", async () => {
    const learner = await prisma.learner.findFirstOrThrow({ where: { tenantId: fx.tenantAId, admissionNumber: "ISO-0001" } });
    const session = await prisma.attendanceSession.create({
      data: { tenantId: fx.tenantAId, schoolId: fx.schoolAId, classGroupId: fx.classAId, sessionDate: new Date("2026-02-02") },
    });
    await prisma.attendanceRecord.create({
      data: { tenantId: fx.tenantAId, sessionId: session.id, learnerId: learner.id, status: "PRESENT" },
    });
    await expect(prisma.attendanceRecord.create({
      data: { tenantId: fx.tenantAId, sessionId: session.id, learnerId: learner.id, status: "ABSENT" },
    })).rejects.toSatisfy(isUniqueConstraintError);
  });
});
