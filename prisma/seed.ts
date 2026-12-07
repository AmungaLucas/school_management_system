/**
 * SchoolManSys - MVP database seed (Document 22 Phase 1, plan day 2).
 *
 * Seeds, in order:
 *   1. The permission catalog and system roles from rbac-catalog.json
 *      (Document 04 Sections 2.3-2.4).
 *   2. A platform administrator from env variables.
 *   3. Optional demo school (SEED_DEMO=1): one tenant with school, campus,
 *      academic year/term and CBE education levels, an owner user, and a
 *      teach-ready cohort (class group, learners, guardian, enrolments, a
 *      term fee structure with assignments, issued invoices and grading
 *      bands) so the finance and parent-portal flows have data on first run.
 *
 * All steps are idempotent upserts - safe to re-run on every migration.
 *
 * Password hashing uses the identity module's scrypt format
 * (scrypt:<saltHex>:<hashHex>) - the SAME code path verifyPassword checks at
 * sign-in. (An earlier draft hashed with bcryptjs here while the runtime
 * verified scrypt, which made every seeded login fail; that defect is closed.)
 *
 * Setup (in the app repository):
 *   npm i -D tsx
 *   package.json:  "prisma": { "seed": "tsx prisma/seed.ts" }
 *   npx prisma migrate deploy && npx prisma db seed
 *
 * Environment:
 *   PLATFORM_ADMIN_EMAIL      email of the platform admin (required)
 *   PLATFORM_ADMIN_PASSWORD   initial password (required) - hashed, never logged
 *   SEED_DEMO                 "1" to create the demo school
 *   DEMO_TENANT_SLUG          slug for the demo tenant (default "demo-school")
 *   DEMO_OWNER_EMAIL          demo owner login (default owner@demo.schoolman.sys)
 *   DEMO_OWNER_PASSWORD       demo owner password (default changed on first login)
 */
import { PrismaClient, TenantStatus, AcademicYearStatus, AcademicTermStatus } from "@prisma/client";
import { hashPassword } from "../src/modules/identity/service.ts";
import catalog from "./rbac-catalog.json";

const prisma = new PrismaClient();

// CBE education levels seeded for the demo school (Document 07 Section 2).
const CBE_LEVELS: Array<{ code: string; name: string; sequence: number }> = [
  { code: "PP1", name: "Pre-Primary 1", sequence: 1 },
  { code: "PP2", name: "Pre-Primary 2", sequence: 2 },
  { code: "G1", name: "Grade 1", sequence: 3 },
  { code: "G2", name: "Grade 2", sequence: 4 },
  { code: "G3", name: "Grade 3", sequence: 5 },
  { code: "G4", name: "Grade 4", sequence: 6 },
  { code: "G5", name: "Grade 5", sequence: 7 },
  { code: "G6", name: "Grade 6", sequence: 8 },
  { code: "G7", name: "Grade 7", sequence: 9 },
  { code: "G8", name: "Grade 8", sequence: 10 },
  { code: "G9", name: "Grade 9", sequence: 11 },
];

function resolveRolePermissions(roleCode: string, granted: string[] | "ALL_NON_PLATFORM"): string[] {
  const allCodes = catalog.permissions.map((p) => p.code);
  if (granted === "ALL_NON_PLATFORM") {
    return allCodes.filter((code) => !code.startsWith("platform."));
  }
  const known = new Set(allCodes);
  const unknown = granted.filter((code) => !known.has(code));
  if (unknown.length > 0) {
    throw new Error(`Role ${roleCode} grants unknown permissions: ${unknown.join(", ")}`);
  }
  return granted;
}

async function seedRbacCatalog(): Promise<void> {
  for (const p of catalog.permissions) {
    await prisma.permission.upsert({
      where: { code: p.code },
      create: { code: p.code, module: p.module, action: p.action, description: p.description },
      update: { module: p.module, action: p.action, description: p.description },
    });
  }

  for (const r of catalog.roles) {
    const role = await prisma.role.upsert({
      where: { code: r.code },
      create: { code: r.code, name: r.name, description: r.description, isSystem: r.isSystem },
      update: { name: r.name, description: r.description, isSystem: r.isSystem },
    });

    // Refresh the role-permission set to match the catalog exactly:
    // grant what the catalog lists, remove what it no longer lists.
    const codes = resolveRolePermissions(r.code, r.permissions as string[] | "ALL_NON_PLATFORM");
    const idByCode = new Map<string, string>();
    for (const code of codes) {
      const perm = await prisma.permission.findUnique({ where: { code } });
      if (perm) idByCode.set(code, perm.id);
    }
    const desiredRolePermissionKeys = new Set(
      [...idByCode.values()].map((permissionId) => `${role.id}:${permissionId}`),
    );
    const existing = await prisma.rolePermission.findMany({ where: { roleId: role.id } });
    for (const rp of existing) {
      const key = `${rp.roleId}:${rp.permissionId}`;
      if (!desiredRolePermissionKeys.has(key)) {
        await prisma.rolePermission.delete({ where: { id: rp.id } });
      }
    }
    for (const permissionId of idByCode.values()) {
      await prisma.rolePermission.upsert({
        where: { roleId_permissionId: { roleId: role.id, permissionId } },
        create: { roleId: role.id, permissionId },
        update: {},
      });
    }
  }
}

async function seedPlatformAdmin(): Promise<void> {
  const email = process.env.PLATFORM_ADMIN_EMAIL;
  const password = process.env.PLATFORM_ADMIN_PASSWORD;
  if (!email || !password) {
    console.log("seed: PLATFORM_ADMIN_EMAIL/PLATFORM_ADMIN_PASSWORD not set - skipping platform admin");
    return;
  }
  const passwordHash = hashPassword(password);
  const user = await prisma.user.upsert({
    where: { email },
    create: { email, fullName: "Platform Administrator", isPlatformAdmin: true, status: "ACTIVE", emailVerifiedAt: new Date() },
    update: { isPlatformAdmin: true },
  });
  await prisma.userCredential.upsert({
    where: { userId: user.id },
    create: { userId: user.id, passwordHash },
    update: { passwordHash },
  });
}

async function seedDemoSchool(): Promise<void> {
  if (process.env.SEED_DEMO !== "1") {
    console.log("seed: SEED_DEMO!=1 - skipping demo school");
    return;
  }
  const slug = process.env.DEMO_TENANT_SLUG ?? "demo-school";
  const ownerEmail = process.env.DEMO_OWNER_EMAIL ?? "owner@demo.schoolman.sys";
  const ownerPassword = process.env.DEMO_OWNER_PASSWORD ?? "ChangeMe-2026!";

  const year = new Date().getFullYear();

  const tenant = await prisma.tenant.upsert({
    where: { slug },
    create: {
      name: "Demo School Group",
      slug,
      status: TenantStatus.ACTIVE,
      provisionedAt: new Date(),
    },
    update: {},
  });

  await prisma.tenantDomain.upsert({
    where: { domain: `${slug}.schoolman.sys` },
    create: { tenantId: tenant.id, domain: `${slug}.schoolman.sys`, isPrimary: true, verifiedAt: new Date() },
    update: {},
  });

  // School ids are cuids (not the tenant id), so the demo school is found by
  // its tenant and created on first run - one school per tenant in the demo.
  let school = await prisma.school.findFirst({ where: { tenantId: tenant.id } });
  if (!school) {
    school = await prisma.school.create({
      data: {
        tenantId: tenant.id,
        name: "Demo School",
        county: "Nairobi",
        town: "Nairobi",
        timezone: "Africa/Nairobi",
      },
    });
  }

  const campus = await prisma.campus.upsert({
    where: { tenantId_schoolId_code: { tenantId: tenant.id, schoolId: school.id, code: "MAIN" } },
    create: { tenantId: tenant.id, schoolId: school.id, name: "Main Campus", code: "MAIN", isMain: true },
    update: {},
  });

  const academicYear = await prisma.academicYear.upsert({
    where: { tenantId_schoolId_code: { tenantId: tenant.id, schoolId: school.id, code: `${year}` } },
    create: {
      tenantId: tenant.id, schoolId: school.id,
      code: `${year}`, name: `Academic Year ${year}`,
      startDate: new Date(`${year}-01-06`), endDate: new Date(`${year}-11-28`),
      status: AcademicYearStatus.ACTIVE, isCurrent: true,
    },
    update: {},
  });

  const term1 = await prisma.academicTerm.upsert({
    where: { tenantId_academicYearId_code: { tenantId: tenant.id, academicYearId: academicYear.id, code: `${year}-T1` } },
    create: {
      tenantId: tenant.id, schoolId: school.id, academicYearId: academicYear.id,
      code: `${year}-T1`, name: "Term 1",
      startDate: new Date(`${year}-01-06`), endDate: new Date(`${year}-04-04`),
      status: AcademicTermStatus.ACTIVE, isCurrent: true,
    },
    update: {},
  });
  await prisma.academicTerm.upsert({
    where: { tenantId_academicYearId_code: { tenantId: tenant.id, academicYearId: academicYear.id, code: `${year}-T2` } },
    create: {
      tenantId: tenant.id, schoolId: school.id, academicYearId: academicYear.id,
      code: `${year}-T2`, name: "Term 2",
      startDate: new Date(`${year}-05-05`), endDate: new Date(`${year}-08-01`),
      status: AcademicTermStatus.PLANNED, isCurrent: false,
    },
    update: {},
  });
  await prisma.academicTerm.upsert({
    where: { tenantId_academicYearId_code: { tenantId: tenant.id, academicYearId: academicYear.id, code: `${year}-T3` } },
    create: {
      tenantId: tenant.id, schoolId: school.id, academicYearId: academicYear.id,
      code: `${year}-T3`, name: "Term 3",
      startDate: new Date(`${year}-09-01`), endDate: new Date(`${year}-11-28`),
      status: AcademicTermStatus.PLANNED, isCurrent: false,
    },
    update: {},
  });

  for (const level of CBE_LEVELS) {
    await prisma.educationLevel.upsert({
      where: { tenantId_schoolId_code: { tenantId: tenant.id, schoolId: school.id, code: level.code } },
      create: {
        tenantId: tenant.id, schoolId: school.id,
        code: level.code, name: level.name, sequence: level.sequence,
      },
      update: {},
    });
  }

  const ownerRole = await prisma.role.findUnique({ where: { code: "SCHOOL_OWNER" } });
  if (!ownerRole) throw new Error("SCHOOL_OWNER role missing - run seedRbacCatalog first");

  const owner = await prisma.user.upsert({
    where: { email: ownerEmail },
    create: {
      email: ownerEmail,
      fullName: "Demo School Owner",
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
      credential: { create: { passwordHash: hashPassword(ownerPassword) } },
    },
    update: {},
  });
  const membership = await prisma.schoolMembership.upsert({
    where: { userId_tenantId: { userId: owner.id, tenantId: tenant.id } },
    create: {
      userId: owner.id, tenantId: tenant.id, schoolId: school.id,
      status: "ACTIVE", activatedAt: new Date(),
    },
    update: {},
  });
  await prisma.membershipRole.upsert({
    where: { membershipId_roleId: { membershipId: membership.id, roleId: ownerRole.id } },
    create: { membershipId: membership.id, roleId: ownerRole.id },
    update: {},
  });

  await prisma.subscription.upsert({
    where: { tenantId: tenant.id },
    create: { tenantId: tenant.id, plan: "PILOT", status: "ACTIVE", currentPeriodStart: new Date() },
    update: {},
  });

  if (process.env.SEED_DEMO_COHORT !== "0") {
    await seedDemoCohort({ tenantId: tenant.id, schoolId: school.id, academicYearId: academicYear.id, termId: term1.id, year });
  }

  console.log(`seed: demo ready - tenant=${slug} school=${school.id} campus=${campus.code} owner=${ownerEmail}`);
}

/** Class group + learners + guardian + enrolments + fees + invoices + grading bands. */
async function seedDemoCohort(ids: { tenantId: string; schoolId: string; academicYearId: string; termId: string; year: number }): Promise<void> {
  const g4 = await prisma.educationLevel.findUnique({
    where: { tenantId_schoolId_code: { tenantId: ids.tenantId, schoolId: ids.schoolId, code: "G4" } },
  });
  if (!g4) throw new Error("G4 education level missing - cannot seed the demo cohort");

  let classGroup = await prisma.classGroup.findFirst({
    where: { tenantId: ids.tenantId, schoolId: ids.schoolId, academicYearId: ids.academicYearId, name: "Grade 4 - Blue" },
  });
  if (!classGroup) {
    classGroup = await prisma.classGroup.create({
      data: {
        tenantId: ids.tenantId, schoolId: ids.schoolId,
        academicYearId: ids.academicYearId, educationLevelId: g4.id,
        name: "Grade 4 - Blue",
      },
    });
  }

  const learnersData = [
    { admissionNumber: "ADM/2026/0001", firstName: "Ada", lastName: "Ochieng", gender: "F", dob: new Date("2017-03-12") },
    { admissionNumber: "ADM/2026/0002", firstName: "Brian", lastName: "Wekesa", gender: "M", dob: new Date("2017-07-25") },
    { admissionNumber: "ADM/2026/0003", firstName: "Cynthia", lastName: "Njoroge", gender: "F", dob: new Date("2017-11-02") },
  ] as const;
  const learnerIds: string[] = [];
  for (const l of learnersData) {
    const learner = await prisma.learner.upsert({
      where: { tenantId_admissionNumber: { tenantId: ids.tenantId, admissionNumber: l.admissionNumber } },
      create: {
        tenantId: ids.tenantId, schoolId: ids.schoolId,
        admissionNumber: l.admissionNumber, firstName: l.firstName, lastName: l.lastName,
        gender: l.gender === "F" ? "FEMALE" : "MALE",
        dateOfBirth: l.dob, status: "ACTIVE", admissionDate: new Date(`${ids.year}-01-06`),
      },
      update: {},
    });
    learnerIds.push(learner.id);
    const enrolment = await prisma.learnerEnrolment.findFirst({
      where: { tenantId: ids.tenantId, learnerId: learner.id, academicYearId: ids.academicYearId },
    });
    if (!enrolment) {
      await prisma.learnerEnrolment.create({
        data: {
          tenantId: ids.tenantId, schoolId: ids.schoolId, learnerId: learner.id,
          classGroupId: classGroup.id, academicYearId: ids.academicYearId,
          status: "ACTIVE", enrolmentDate: new Date(`${ids.year}-01-06`),
        },
      });
    }
  }

  // Demo guardian with a working account (parent portal sign-in).
  const guardianEmail = process.env.DEMO_GUARDIAN_EMAIL ?? "guardian@demo.schoolman.sys";
  const guardianPassword = process.env.DEMO_GUARDIAN_PASSWORD ?? "ChangeMe-2026!";
  const guardianUser = await prisma.user.upsert({
    where: { email: guardianEmail },
    create: {
      email: guardianEmail,
      fullName: "Grace Ochieng",
      status: "ACTIVE",
      emailVerifiedAt: new Date(),
      credential: { create: { passwordHash: hashPassword(guardianPassword) } },
    },
    update: {},
  });
  let guardian = await prisma.guardian.findFirst({
    where: { tenantId: ids.tenantId, phoneNumber: "254700111222" },
  });
  if (!guardian) {
    guardian = await prisma.guardian.create({
      data: {
        tenantId: ids.tenantId, schoolId: ids.schoolId,
        userId: guardianUser.id,
        firstName: "Grace", lastName: "Ochieng",
        phoneNumber: "254700111222", email: guardianEmail,
      },
    });
  } else {
    await prisma.guardian.update({ where: { id: guardian.id }, data: { userId: guardianUser.id } });
  }
  for (const learnerId of learnerIds.slice(0, 2)) {
    const link = await prisma.guardianLink.findFirst({
      where: { tenantId: ids.tenantId, learnerId, guardianId: guardian.id },
    });
    if (!link) {
      await prisma.guardianLink.create({
        data: {
          tenantId: ids.tenantId, learnerId, guardianId: guardian.id,
          relationship: "MOTHER", isPrimaryContact: true, isEmergencyContact: true,
          isAuthorisedPickup: true, receivesFinancialComms: true, receivesAcademicComms: true,
          accessLevel: "FULL", status: "ACTIVE",
        },
      });
    }
  }

  // Term fee structure + assignments + issued invoices (finance demo data).
  const category = await prisma.feeCategory.upsert({
    where: { tenantId_schoolId_code: { tenantId: ids.tenantId, schoolId: ids.schoolId, code: "TUITION" } },
    create: { tenantId: ids.tenantId, schoolId: ids.schoolId, code: "TUITION", name: "Tuition" },
    update: {},
  });
  const structure = await prisma.feeStructure.upsert({
    where: { tenantId_schoolId_termId_classGroupId_name: { tenantId: ids.tenantId, schoolId: ids.schoolId, termId: ids.termId, classGroupId: classGroup.id, name: "Term 1 Tuition (Grade 4)" } },
    create: {
      tenantId: ids.tenantId, schoolId: ids.schoolId,
      name: "Term 1 Tuition (Grade 4)",
      academicYearId: ids.academicYearId, termId: ids.termId,
      educationLevelId: g4.id, classGroupId: classGroup.id,
      totalAmount: 12000, isActive: true,
    },
    update: {},
  });
  const item = await prisma.feeStructureItem.upsert({
    where: { id: (await prisma.feeStructureItem.findFirst({ where: { tenantId: ids.tenantId, feeStructureId: structure.id, name: "Tuition" } }))?.id ?? "new" },
    create: {
      tenantId: ids.tenantId, feeStructureId: structure.id, feeCategoryId: category.id,
      name: "Tuition", amount: 12000, sortOrder: 1, isMandatory: true,
    },
    update: { amount: 12000 },
  });

  for (let i = 0; i < learnerIds.length; i++) {
    const learnerId = learnerIds[i]!;
    const activeKey = `${ids.tenantId}:${learnerId}:${structure.id}`;
    await prisma.learnerFeeAssignment.upsert({
      where: { activeKey },
      create: {
        tenantId: ids.tenantId, schoolId: ids.schoolId,
        learnerId, feeStructureId: structure.id, termId: ids.termId,
        status: "ACTIVE", activeKey, assignedAt: new Date(),
      },
      update: {},
    });
    const invoiceNumber = `INV/${ids.year}/${String(i + 1).padStart(4, "0")}`;
    await prisma.invoice.upsert({
      where: { tenantId_invoiceNumber: { tenantId: ids.tenantId, invoiceNumber } },
      create: {
        tenantId: ids.tenantId, schoolId: ids.schoolId,
        invoiceNumber, learnerId, termId: ids.termId,
        issueDate: new Date(), dueDate: new Date(Date.now() + 30 * 24 * 3600 * 1000),
        totalAmount: 12000, amountPaid: 0, status: "ISSUED",
        items: {
          create: {
            tenantId: ids.tenantId, feeStructureItemId: item.id,
            description: "Tuition", quantity: 1, unitAmount: 12000, lineTotal: 12000,
          },
        },
      },
      update: {},
    });
  }

  // CBE-style grading bands for the report cards screen.
  const bands = [
    { code: "EXCEEDING", label: "Exceeding Expectation", min: 80, max: 100, sortOrder: 1 },
    { code: "MEETING", label: "Meeting Expectation", min: 65, max: 79.99, sortOrder: 2 },
    { code: "APPROACHING", label: "Approaching Expectation", min: 50, max: 64.99, sortOrder: 3 },
    { code: "BELOW", label: "Below Expectation", min: 25, max: 49.99, sortOrder: 4 },
    { code: "BEGINNING", label: "Beginning", min: 0, max: 24.99, sortOrder: 5 },
  ] as const;
  for (const b of bands) {
    const existing = await prisma.gradingBand.findFirst({
      where: { tenantId: ids.tenantId, code: b.code },
    });
    if (!existing) {
      await prisma.gradingBand.create({
        data: {
          tenantId: ids.tenantId, schoolId: ids.schoolId,
          code: b.code, label: b.label,
          minScore: b.min, maxScore: b.max, sortOrder: b.sortOrder,
        },
      });
    }
  }

  console.log(`seed: demo cohort - class=${classGroup.name} learners=${learnerIds.length} guardian=${guardianEmail} invoices=${learnerIds.length}`);
}

async function main(): Promise<void> {
  await seedRbacCatalog();
  await seedPlatformAdmin();
  await seedDemoSchool();
  console.log("seed: done");
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
