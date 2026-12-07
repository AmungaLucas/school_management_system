/**
 * SchoolManSys - CSV learner import tests (audit Ch.5 §5.4): parsing (quotes,
 * gender aliases), dry-run, per-row error collection, guardian reuse,
 * partial commits. Rows ride the real registerLearner path.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLearnersCsv, importLearners } from "../../src/modules/learners/import.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";

const CLASS_GROUP = { id: "cg-1", tenantId: "t1", academicYearId: "y1", name: "Grade 4 - Blue" };

function makeStore() {
  const learners: Array<{ id: string; tenantId: string; schoolId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; gender?: string | null; dateOfBirth?: Date | null; status: string }> = [];
  const guardians: Array<{ id: string; tenantId: string; schoolId: string; firstName: string; lastName: string; phoneNumber: string | null }> = [];
  const links: Array<{ tenantId: string; schoolId: string; learnerId: string; guardianId: string; relationship: string; isPrimaryContact: boolean; accessLevel: string }> = [];
  const enrolments: Array<{ tenantId: string; schoolId: string; learnerId: string; classGroupId: string; academicYearId: string; status: string }> = [];
  const audit: string[] = [];
  const ctx: TenantContext = {
    userId: "u1", tenantId: "t1", schoolId: "s1", membershipId: "m1",
    membershipStatus: "ACTIVE", roleCodes: [], permissions: new Set(["learners.create"]),
  } as unknown as TenantContext;
  return { learners, guardians, links, enrolments, audit, ctx };
}

function importDb(store: ReturnType<typeof makeStore>) {
  let learnerSeq = 0;
  let guardianSeq = 0;
  return {
    findClassGroup: async () => CLASS_GROUP,
    findLearnerById: async (id: string) => store.learners.find((l) => l.id === id) ?? null,
    findLearnerByAdmission: async (_t: string, admissionNumber: string) => store.learners.find((l) => l.admissionNumber === admissionNumber) ?? null,
    countLearners: async () => store.learners.length,
    listLearners: async () => ({ rows: [], total: 0 }),
    createLearner: async (data: Omit<(typeof store.learners)[number], "id">) => {
      const learner = { ...data, id: `learner-${++learnerSeq}` };
      store.learners.push(learner);
      return learner;
    },
    updateLearnerStatus: async () => {},
    createEnrolment: async (data: (typeof store.enrolments)[number]) => {
      store.enrolments.push(data);
    },
    withdrawEnrolments: async () => {},
    findGuardian: async (_t: string, guardianId: string) => store.guardians.find((g) => g.id === guardianId) ?? null,
    createGuardian: async (data: Omit<(typeof store.guardians)[number], "id">) => {
      const guardian = { ...data, id: `guardian-${++guardianSeq}` };
      store.guardians.push(guardian);
      return guardian;
    },
    createGuardianLink: async (data: (typeof store.links)[number]) => {
      store.links.push(data);
    },
    createIdentifier: async () => {},
    writeAudit: async (entry: { action: string }) => {
      store.audit.push(entry.action);
    },
    findGuardianByPhone: async (_t: string, phoneNumber: string) => store.guardians.find((g) => g.phoneNumber === phoneNumber) ?? null,
  } as never;
}

const GOOD_CSV = `admissionNumber,firstName,middleName,lastName,gender,dateOfBirth,guardianFirstName,guardianLastName,guardianPhone,guardianRelationship
ADM/2026/0100,Ada,,Ochieng,F,2017-03-12,Grace,Ochieng,0711222333,MOTHER
,Brian,,Wekesa,M,2017-07-25,,,
ADM/2026/0101,"Ada Mumbi",,Kamau,F,,,,
`;

test("parseLearnersCsv reads quoted fields, maps F/M and reports bad columns", () => {
  const parsed = parseLearnersCsv(GOOD_CSV);
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.rows.length, 3);
  assert.equal(parsed.rows[0]!.gender, "FEMALE"); // F alias mapped
  assert.equal(parsed.rows[1]!.gender, "MALE");
  assert.equal(parsed.rows[2]!.firstName, "Ada Mumbi");
  const missing = parseLearnersCsv("admissionNumber,firstname\n1,Ada");
  assert.equal(missing.errors.length, 1);
  assert.match(missing.errors[0]!.message, /lastname/);
});

test("dry run validates every row and writes nothing", async () => {
  const store = makeStore();
  const result = await importLearners(store.ctx, importDb(store), { csv: GOOD_CSV, classGroupId: CLASS_GROUP.id, dryRun: true });
  assert.equal(result.dryRun, true);
  assert.equal(result.created, 3);
  assert.equal(store.learners.length, 0);
  assert.equal(store.enrolments.length, 0);
});

test("a real import creates learners + enrolments, generates admission numbers, reuses guardians", async () => {
  const store = makeStore();
  const db = importDb(store);
  const result = await importLearners(store.ctx, db, { csv: GOOD_CSV, classGroupId: CLASS_GROUP.id, dryRun: false });
  assert.equal(result.created, 3);
  assert.equal(store.learners.length, 3);
  assert.equal(store.learners[1]!.admissionNumber, "ADM/2026/0002"); // count-based generator starts after the explicit import
  assert.equal(store.enrolments.length, 3);
  assert.equal(store.enrolments[0]!.academicYearId, "y1"); // from the class group
  assert.equal(store.guardians.length, 1); // Grace created once
  assert.equal(store.links.length, 1);
  assert.equal(result.guardiansLinked, 1);
  assert.ok(store.audit.filter((a) => a === "learner.registered").length === 3);
});

test("invalid rows are skipped and reported, valid rows still commit", async () => {
  const store = makeStore();
  const csv = `firstName,lastName
Zawadi,Ochieng
OnlyOne
X,Y
`;
  const result = await importLearners(store.ctx, importDb(store), { csv, classGroupId: CLASS_GROUP.id, dryRun: false });
  assert.equal(result.created, 2); // Zawadi + X Y (names are the only required columns)
  assert.equal(result.skipped, 1); // "OnlyOne" has no lastName
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]!.line, 3);
  assert.equal(store.learners.length, 2);
});

test("guardian columns must come as a set; partial guardian rows are rejected", async () => {
  const store = makeStore();
  const csv = `firstName,lastName,guardianFirstName,guardianPhone
Ada,Ochieng,Grace,
`;
  const result = await importLearners(store.ctx, importDb(store), { csv, classGroupId: CLASS_GROUP.id, dryRun: false });
  assert.equal(result.created, 0);
  assert.equal(result.skipped, 1);
  assert.match(result.errors[0]!.message, /as a set/);
});

test("duplicate admission numbers clash with the tenant unique", async () => {
  const store = makeStore();
  const csv = `admissionNumber,firstName,lastName
ADM/1,Ada,Ochieng
ADM/1,Brian,Wekesa
`;
  const result = await importLearners(store.ctx, importDb(store), { csv, classGroupId: CLASS_GROUP.id, dryRun: false });
  assert.equal(result.created, 1);
  assert.equal(result.skipped, 1);
  assert.match(result.errors[0]!.message, /already in use/i);
});
