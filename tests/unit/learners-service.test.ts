/**
 * SchoolManSys - learners service unit tests with an in-memory LearnersDb
 * (the mock doubles as the adapter contract documented in CONTRACT.md).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/learners-service.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  archiveLearner,
  getLearner,
  listLearners,
  registerLearner,
  type LearnersDb,
} from "../../src/modules/learners/service.ts";
import { normalizeKenyanPhone, validateRegisterLearnerInput } from "../../src/modules/learners/validators.ts";

// ── In-memory LearnersDb ─────────────────────────────────────────────────────

interface Store {
  classGroups: Map<string, { id: string; academicYearId: string; name: string; tenantId: string }>;
  learners: Array<{ id: string; tenantId: string; schoolId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; dateOfBirth?: Date | null; gender?: string | null; status: string; admissionDate?: Date | null; createdAt: Date }>;
  enrolments: Array<{ id: string; tenantId: string; schoolId: string; learnerId: string; classGroupId: string; academicYearId: string; status: string; enrolmentDate: Date }>;
  guardians: Array<{ id: string; tenantId: string; schoolId: string; firstName: string; lastName: string; phoneNumber?: string | null }>;
  guardianLinks: Array<{ tenantId: string; schoolId: string; learnerId: string; guardianId: string; relationship: string; isPrimaryContact: boolean; accessLevel: string }>;
  identifiers: Array<{ tenantId: string; learnerId: string; type: string; identifierValue: string; issuedBy?: string }>;
  audit: Array<{ tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown }>;
}

function makeStore(): Store {
  return {
    classGroups: new Map([
      ["cls_1", { id: "cls_1", academicYearId: "ayr_2026", name: "Grade 4 - Blue", tenantId: "tnt_demo" }],
      ["cls_9", { id: "cls_9", academicYearId: "ayr_2026", name: "Grade 9 - Rival", tenantId: "tnt_rival" }],
    ]),
    learners: [], enrolments: [], guardians: [], guardianLinks: [], identifiers: [], audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): LearnersDb {
  const nextId = () => `id_${String(++seq).padStart(4, "0")}`;
  return {
    async findClassGroup(tenantId, classGroupId) {
      const cg = store.classGroups.get(classGroupId);
      return cg && cg.tenantId === tenantId ? { id: cg.id, academicYearId: cg.academicYearId, name: cg.name } : null;
    },
    async findLearnerById(id) {
      return store.learners.find((l) => l.id === id) ?? null;
    },
    async findLearnerByAdmission(tenantId, admissionNumber) {
      return store.learners.find((l) => l.tenantId === tenantId && l.admissionNumber === admissionNumber) ?? null;
    },
    async countLearners(tenantId) {
      return store.learners.filter((l) => l.tenantId === tenantId).length;
    },
    async listLearners(where) {
      const enrolmentClass = new Set(
        store.enrolments.filter((e) => e.tenantId === where.tenantId && (!where.classGroupId || e.classGroupId === where.classGroupId)).map((e) => e.learnerId),
      );
      const search = where.search?.toLowerCase();
      const matched = store.learners
        .filter((l) => l.tenantId === where.tenantId)
        .filter((l) => !where.status || l.status === where.status)
        .filter((l) => !where.classGroupId || enrolmentClass.has(l.id))
        .filter((l) => !search || `${l.firstName} ${l.lastName} ${l.admissionNumber}`.toLowerCase().includes(search));
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createLearner(data) {
      // Mirror the schema's @@unique([tenantId, admissionNumber]).
      if (store.learners.some((l) => l.tenantId === data.tenantId && l.admissionNumber === data.admissionNumber)) {
        throw new Error("UNIQUE_VIOLATION: learners.tenantId_admissionNumber");
      }
      const learner = { ...data, id: nextId(), createdAt: new Date() } as (typeof store.learners)[number];
      store.learners.push(learner);
      return learner;
    },
    async updateLearnerStatus(id, status) {
      const learner = store.learners.find((l) => l.id === id);
      if (learner) learner.status = status;
    },
    async createEnrolment(data) {
      const enrolment = { ...data, id: nextId() } as (typeof store.enrolments)[number];
      store.enrolments.push(enrolment);
      return enrolment;
    },
    async withdrawEnrolments(tenantId, learnerId, status) {
      for (const e of store.enrolments) {
        if (e.tenantId === tenantId && e.learnerId === learnerId && e.status === "ACTIVE") e.status = status;
      }
    },
    async findGuardian(tenantId, guardianId) {
      const g = store.guardians.find((x) => x.id === guardianId);
      return g && g.tenantId === tenantId ? g : null;
    },
    async createGuardian(data) {
      const guardian = { ...data, id: nextId() } as (typeof store.guardians)[number];
      store.guardians.push(guardian);
      return guardian;
    },
    async createGuardianLink(data) {
      store.guardianLinks.push(data);
    },
    async createIdentifier(data) {
      store.identifiers.push(data);
    },
    async writeAudit(entry) {
      store.audit.push(entry);
    },
  };
}

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_admin",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_1",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set(["learners.view", "learners.create", "learners.archive"]),
    ipAddress: "10.0.0.1",
    userAgent: "vitest-agent",
    ...overrides,
  };
}

const baseInput = {
  firstName: "Amina", middleName: "Wanjiku", lastName: "Otieno",
  dateOfBirth: "2016-03-14", gender: "FEMALE" as const,
  classGroupId: "cls_1",
  identifiers: [{ type: "BIRTH_CERTIFICATE" as const, identifierValue: "KC/2024/556677" }],
  guardians: [{ firstName: "Grace", lastName: "Otieno", phoneNumber: "0712 345 678", relationship: "MOTHER" as const, isPrimaryContact: true, accessLevel: "FULL" as const }],
};

// ── Validator checks ─────────────────────────────────────────────────────────

test("normalizeKenyanPhone handles 07…, 01…, +254… and rejects foreign formats", () => {
  assert.equal(normalizeKenyanPhone("0712 345 678"), "+254712345678");
  assert.equal(normalizeKenyanPhone("0110 000 111"), "+254110000111");
  assert.equal(normalizeKenyanPhone("+254722000111"), "+254722000111");
  assert.equal(normalizeKenyanPhone("12345"), null);
  assert.equal(normalizeKenyanPhone("+447700900123"), null);
});

test("validators reject a learner under 2 and unknown gender, accept a good input", () => {
  const bad = validateRegisterLearnerInput({ ...baseInput, dateOfBirth: "2025-09-01", gender: "X" as never });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "dateOfBirth"));
    assert.ok(bad.errors.some((e) => e.field === "gender"));
  }
  const good = validateRegisterLearnerInput(baseInput);
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.guardians[0]?.phoneNumber, "+254712345678");
    assert.equal(good.value.dateOfBirth?.getUTCFullYear(), 2016);
  }
});

test("validators require names and a class selection", () => {
  const bad = validateRegisterLearnerInput({ ...baseInput, firstName: "  ", classGroupId: "" });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.ok(bad.errors.some((e) => e.field === "firstName"));
    assert.ok(bad.errors.some((e) => e.field === "classGroupId"));
  }
});

// ── Service checks ───────────────────────────────────────────────────────────

test("registerLearner creates learner, enrolment, guardian link, identifier and audit", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const result = await registerLearner(ctx, db, baseInput);

  assert.equal(result.status, "ACTIVE");
  assert.match(String(result.admissionNumber), /^ADM\/\d{4}\/0001$/);
  assert.equal(store.learners.length, 1);
  assert.equal(store.enrolments.length, 1);
  assert.equal(store.enrolments[0]?.classGroupId, "cls_1");
  assert.equal(store.enrolments[0]?.status, "ACTIVE");
  assert.equal(store.guardians.length, 1);
  assert.equal(store.guardians[0]?.phoneNumber, "+254712345678");
  assert.equal(store.guardianLinks.length, 1);
  assert.equal(store.guardianLinks[0]?.relationship, "MOTHER");
  assert.equal(store.identifiers.length, 1);
  assert.equal(store.identifiers[0]?.type, "BIRTH_CERTIFICATE");
  assert.equal(store.audit.length, 1);
  assert.equal(store.audit[0]?.action, "learner.registered");
  assert.equal(store.audit[0]?.actorUserId, "usr_admin");
});

test("registerLearner without permission is blocked before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set(["learners.view"]) });

  await assert.rejects(() => registerLearner(ctx, db, baseInput), ForbiddenError);
  assert.equal(store.learners.length, 0);
  assert.equal(store.audit.length, 0);
});

test("duplicate admission number within the tenant conflicts; other tenants unaffected", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await registerLearner(buildContext(), db, { ...baseInput, admissionNumber: "ADM/2026/0100" });

  await assert.rejects(
    () => registerLearner(buildContext(), db, { ...baseInput, admissionNumber: "ADM/2026/0100", firstName: "Brian" }),
    ConflictError,
  );
  assert.equal(store.learners.length, 1); // nothing persisted for the clash

  // Same admission number under the rival tenant is a separate namespace.
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival", roleCodes: ["SCHOOL_ADMIN"], permissions: new Set(["learners.view", "learners.create"]) });
  const result = await registerLearner(rival, db, { ...baseInput, classGroupId: "cls_9", admissionNumber: "ADM/2026/0100" });
  assert.equal(result.admissionNumber, "ADM/2026/0100");
});

test("registerLearner rejects a class group from another tenant as NOT_FOUND", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await assert.rejects(
    () => registerLearner(buildContext(), db, { ...baseInput, classGroupId: "cls_9" }),
    NotFoundError,
  );
  assert.equal(store.learners.length, 0);
});

test("getLearner blocks cross-tenant ids even though the row exists globally", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const created = await registerLearner(buildContext(), db, baseInput);

  const rival = buildContext({ tenantId: "tnt_rival", schoolId: "sch_rival", permissions: new Set(["learners.view"]) });
  await assert.rejects(() => getLearner(rival, db, String(created.id)), CrossTenantAccessError);

  const owner = buildContext();
  const fetched = await getLearner(owner, db, String(created.id));
  assert.equal(fetched.admissionNumber, created.admissionNumber);
});

test("listLearners only ever returns the context tenant's rows", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await registerLearner(buildContext(), db, baseInput);
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival", permissions: new Set(["learners.view", "learners.create"]) });
  await registerLearner(rival, db, { ...baseInput, firstName: "Zawadi", classGroupId: "cls_9" });

  const mine = await listLearners(buildContext(), db, {});
  assert.equal(mine.total, 1);
  assert.equal(mine.rows[0]?.firstName, "Amina");

  const rivalList = await listLearners(rival, db, { search: "amina" });
  assert.equal(rivalList.total, 0); // rival cannot search into the demo tenant

  await assert.rejects(() => listLearners(buildContext({ permissions: new Set([]) }), db, {}), ForbiddenError);
});

test("archiveLearner updates status, withdraws enrolment, audits before/after and guards repeats", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const created = await registerLearner(buildContext(), db, baseInput);
  const learnerId = String(created.id);

  const result = await archiveLearner(buildContext(), db, {
    learnerId, status: "TRANSFERRED_OUT", reason: "Family relocated to Kisumu", exitDate: "2026-06-30",
  });
  assert.equal(result.status, "TRANSFERRED_OUT");
  assert.equal(store.learners.find((l) => l.id === learnerId)?.status, "TRANSFERRED_OUT");
  assert.equal(store.enrolments[0]?.status, "TRANSFERRED_OUT");

  const audit = store.audit.find((a) => a.action === "learner.status_changed");
  assert.ok(audit);
  const before = audit?.beforeData as { status: string };
  const after = audit?.afterData as { status: string; reason: string };
  assert.equal(before.status, "ACTIVE");
  assert.equal(after.status, "TRANSFERRED_OUT");
  assert.equal(after.reason, "Family relocated to Kisumu");

  // A transferred-out learner can later be archived...
  await archiveLearner(buildContext(), db, { learnerId, status: "ARCHIVED", reason: "Records cleanup" });
  assert.equal(store.learners.find((l) => l.id === learnerId)?.status, "ARCHIVED");

  // ...but an already-archived learner cannot be archived again.
  await assert.rejects(
    () => archiveLearner(buildContext(), db, { learnerId, status: "WITHDRAWN" }),
    ConflictError,
  );
});

test("archiveLearner without learners.archive permission never touches data", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const created = await registerLearner(buildContext(), db, baseInput);
  const ctx = buildContext({ permissions: new Set(["learners.view", "learners.create"]) });

  await assert.rejects(
    () => archiveLearner(ctx, db, { learnerId: String(created.id), status: "WITHDRAWN" }),
    ForbiddenError,
  );
  assert.equal(store.learners.find((l) => l.id === created.id)?.status, "ACTIVE");
});

test("registerLearner with an invalid guardian phone surfaces fieldErrors (422)", async () => {
  const store = makeStore();
  const db = makeDb(store);
  try {
    await registerLearner(buildContext(), db, {
      ...baseInput,
      guardians: [{ firstName: "Grace", lastName: "Otieno", phoneNumber: "077 12", relationship: "MOTHER", isPrimaryContact: true, accessLevel: "FULL" }],
    });
    assert.fail("expected ValidationError");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.equal(e.fieldErrors?.[0]?.field, "guardians[0].phoneNumber");
    assert.equal(store.learners.length, 0);
  }
});
