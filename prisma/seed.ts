/**
 * SchoolManSys - MVP database seed (Document 22 Phase 1, plan day 2).
 *
 * Seeds, in order:
 *   1. The permission catalog and system roles from rbac-catalog.json
 *      (Document 04 Sections 2.3-2.4).
 *   2. A platform administrator from env variables.
 *   3. Optional demo school (SEED_DEMO=1): one tenant with school, campus,
 *      academic year/term and CBE education levels, plus an owner user.
 *
 * All steps are idempotent upserts - safe to re-run on every migration.
 *
 * Setup (in the app repository):
 *   npm i -D tsx bcryptjs @types/bcryptjs
 *   package.json:  "prisma": { "seed": "tsx prisma/seed.ts" }
 *   npx prisma migrate dev && npx prisma db seed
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
import bcrypt from "bcryptjs";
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
  const passwordHash = await bcrypt.hash(password, 12);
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

  await prisma.academicTerm.upsert({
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

  const ownerHash = await bcrypt.hash(ownerPassword, 12);
  const owner = await prisma.user.upsert({
    where: { email: ownerEmail },
    create: { email: ownerEmail, fullName: "Demo School Owner", status: "ACTIVE", emailVerifiedAt: new Date() },
    update: {},
  });
  await prisma.userCredential.upsert({
    where: { userId: owner.id },
    create: { userId: owner.id, passwordHash: ownerHash },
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

  console.log(`seed: demo ready - tenant=${slug} school=${school.id} campus=${campus.code} owner=${ownerEmail}`);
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
