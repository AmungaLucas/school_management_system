/**
 * SchoolManSys - fees service unit tests with an in-memory FeesDb (the mock
 * doubles as the adapter contract documented in CONTRACT.md and enforces the
 * schema uniques: fee_categories [tenantId, schoolId, code],
 * fee_structures [tenantId, schoolId, termId, classGroupId, name]
 * (schema-gap closure 2026-12-07) and the active-only learner_fee_assignments
 * unique on activeKey (CANCELLED rows carry null and never block
 * re-assignment).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/fees.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  addStructureItem,
  assignFeeToLearner,
  cancelFeeAssignment,
  computeLearnerTermCharges,
  createFeeCategory,
  createFeeStructure,
  listAssignments,
  listStructures,
  type FeesDb,
} from "../../src/modules/fees/service.ts";
import { round2, validateFeeAssignmentInput, validateFeeCategoryInput, validateFeeStructureInput, validateFeeStructureItemInput } from "../../src/modules/fees/validators.ts";

// ── In-memory FeesDb ─────────────────────────────────────────────────────────

interface Store {
  terms: Map<string, { id: string; tenantId: string; academicYearId: string; name: string }>;
  classGroups: Map<string, { id: string; tenantId: string; academicYearId: string; educationLevelId?: string | null; name: string }>;
  learners: Map<string, { id: string; tenantId: string; status: string }>;
  feeCategories: Array<{ id: string; tenantId: string; schoolId: string; code: string; name: string; description?: string | null; isActive: boolean }>;
  feeStructures: Array<{ id: string; tenantId: string; schoolId: string; name: string; academicYearId: string; termId: string; educationLevelId?: string | null; classGroupId?: string | null; boardingType: string; totalAmount: number; isActive: boolean }>;
  items: Array<{ id: string; tenantId: string; feeStructureId: string; feeCategoryId?: string | null; name: string; amount: number; isMandatory: boolean }>;
  assignments: Array<{ id: string; tenantId: string; schoolId: string; learnerId: string; feeStructureId: string; termId: string; customAmountOverride?: number | null; startDate?: string | null; endDate?: string | null; activeKey?: string | null; status: string; assignedAt: Date }>;
  audit: Array<{ tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string; afterData?: unknown }>;
}

function makeStore(): Store {
  return {
    terms: new Map([
      ["term_2026_t1", { id: "term_2026_t1", tenantId: "tnt_demo", academicYearId: "ayr_2026", name: "Term 1 2026" }],
      ["term_2026_t2", { id: "term_2026_t2", tenantId: "tnt_demo", academicYearId: "ayr_2026", name: "Term 2 2026" }],
      ["term_rival_t1", { id: "term_rival_t1", tenantId: "tnt_rival", academicYearId: "ayr_rival", name: "Rival Term 1" }],
    ]),
    classGroups: new Map([
      ["cls_g4_blue", { id: "cls_g4_blue", tenantId: "tnt_demo", academicYearId: "ayr_2026", educationLevelId: "edu_g4", name: "Grade 4 - Blue" }],
      ["cls_g4_green", { id: "cls_g4_green", tenantId: "tnt_demo", academicYearId: "ayr_2026", educationLevelId: "edu_g4", name: "Grade 4 - Green" }],
      ["cls_rival", { id: "cls_rival", tenantId: "tnt_rival", academicYearId: "ayr_rival", educationLevelId: "edu_g4", name: "Rival Grade 4" }],
    ]),
    learners: new Map([
      ["lrn_amina", { id: "lrn_amina", tenantId: "tnt_demo", status: "ACTIVE" }],
      ["lrn_brian", { id: "lrn_brian", tenantId: "tnt_demo", status: "ACTIVE" }],
      ["lrn_rival", { id: "lrn_rival", tenantId: "tnt_rival", status: "ACTIVE" }],
    ]),
    feeCategories: [], feeStructures: [], items: [], assignments: [], audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): FeesDb {
  const nextId = () => `id_${String(++seq).padStart(4, "0")}`;
  return {
    async findTerm(tenantId, termId) {
      const term = store.terms.get(termId);
      return term && term.tenantId === tenantId ? term : null;
    },
    async findClassGroup(tenantId, classGroupId) {
      const cg = store.classGroups.get(classGroupId);
      return cg && cg.tenantId === tenantId ? cg : null;
    },
    async findLearnerById(id) {
      return store.learners.get(id) ?? null;
    },
    async findFeeCategoryByCode(tenantId, code) {
      return store.feeCategories.find((c) => c.tenantId === tenantId && c.code === code) ?? null;
    },
    async findFeeCategoryById(tenantId, id) {
      return store.feeCategories.find((c) => c.tenantId === tenantId && c.id === id) ?? null;
    },
    async findStructureByName(tenantId, termId, classGroupId, name) {
      return store.feeStructures.find((s) => s.tenantId === tenantId && s.termId === termId && s.classGroupId === classGroupId && s.name === name) ?? null;
    },
    async findStructureById(id) {
      return store.feeStructures.find((s) => s.id === id) ?? null;
    },
    async listItemsForStructure(tenantId, feeStructureId) {
      return store.items.filter((i) => i.tenantId === tenantId && i.feeStructureId === feeStructureId);
    },
    async listAssignmentsForLearner(tenantId, learnerId, status) {
      return store.assignments.filter((a) => a.tenantId === tenantId && a.learnerId === learnerId && (!status || a.status === status));
    },
    async listStructures(where) {
      const matched = store.feeStructures
        .filter((s) => s.tenantId === where.tenantId)
        .filter((s) => !where.termId || s.termId === where.termId)
        .filter((s) => !where.classGroupId || s.classGroupId === where.classGroupId)
        .filter((s) => !where.academicYearId || s.academicYearId === where.academicYearId)
        .filter((s) => where.isActive === undefined || s.isActive === where.isActive);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async listAssignments(where) {
      const matched = store.assignments
        .filter((a) => a.tenantId === where.tenantId)
        .filter((a) => !where.learnerId || a.learnerId === where.learnerId)
        .filter((a) => !where.feeStructureId || a.feeStructureId === where.feeStructureId)
        .filter((a) => !where.termId || a.termId === where.termId)
        .filter((a) => !where.status || a.status === where.status);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createFeeCategory(data) {
      // Mirror the schema's @@unique([tenantId, schoolId, code]).
      if (store.feeCategories.some((c) => c.tenantId === data.tenantId && c.schoolId === data.schoolId && c.code === data.code)) {
        throw new Error("UNIQUE_VIOLATION: fee_categories.tenantId_schoolId_code");
      }
      const row = { ...data, id: nextId() };
      store.feeCategories.push(row);
      return row;
    },
    async createFeeStructure(data) {
      // Mirror the business unique [tenantId, termId, classGroupId, name].
      if (store.feeStructures.some((s) => s.tenantId === data.tenantId && s.termId === data.termId && s.classGroupId === data.classGroupId && s.name === data.name)) {
        throw new Error("UNIQUE_VIOLATION: fee_structures.tenantId_termId_classGroupId_name");
      }
      const row = { ...data, id: nextId() };
      store.feeStructures.push(row);
      return row;
    },
    async createStructureItem(data) {
      const row = { ...data, id: nextId() };
      store.items.push(row);
      return row;
    },
    async updateStructureTotal(feeStructureId, totalAmount) {
      const structure = store.feeStructures.find((s) => s.id === feeStructureId);
      if (structure) structure.totalAmount = totalAmount;
    },
    async findAssignmentById(id) {
      return store.assignments.find((a) => a.id === id) ?? null;
    },
    async updateAssignmentStatus(id, status, activeKey) {
      const row = store.assignments.find((a) => a.id === id);
      if (row) { row.status = status; row.activeKey = activeKey; }
    },
    async createFeeAssignment(data) {
      // Mirror the schema-gap closure: the single-column unique on activeKey
      // only spans ACTIVE rows (CANCELLED rows carry null, never a block).
      if (data.activeKey && store.assignments.some((a) => a.activeKey === data.activeKey)) {
        throw new Error("UNIQUE_VIOLATION: learner_fee_assignments.activeKey");
      }
      const row = { ...data, id: nextId(), assignedAt: new Date() };
      store.assignments.push(row);
      return row;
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
    roleCodes: ["FINANCE_OFFICER"],
    permissions: new Set(["finance.fees.manage"]),
    ipAddress: "10.0.0.1",
    userAgent: "fees-agent",
    ...overrides,
  };
}

function rivalContext(): TenantContext {
  return buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });
}

/** Seeds the charge-computation fixture; returns the created structure ids. */
async function seedChargesFixture(store: Store, db: FeesDb) {
  const ctx = buildContext();
  const t1 = "term_2026_t1";
  const t2 = "term_2026_t2";
  const core = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: t1, classGroupId: "cls_g4_blue" });
  await addStructureItem(ctx, db, String(core.id), { name: "Tuition", amount: 12000.50 });
  await addStructureItem(ctx, db, String(core.id), { name: "Activity", amount: 3000.25 });
  const uniform = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Uniform", termId: t1, classGroupId: "cls_g4_blue" });
  await addStructureItem(ctx, db, String(uniform.id), { name: "Uniform Pack", amount: 1500 });
  const boarding = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Boarding", termId: t1, classGroupId: "cls_g4_blue" });
  await addStructureItem(ctx, db, String(boarding.id), { name: "Boarding & Meals", amount: 8000 });
  const term2 = await createFeeStructure(ctx, db, { name: "Grade 4 Term 2 Core", termId: t2, classGroupId: "cls_g4_blue" });
  await addStructureItem(ctx, db, String(term2.id), { name: "Term 2 Tuition", amount: 9999 });
  const oneOff = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 One-off", termId: t1, classGroupId: "cls_g4_blue" });
  await addStructureItem(ctx, db, String(oneOff.id), { name: "One-off Levy", amount: 500 });

  await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(core.id), startDate: "2026-01-05" });
  await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(uniform.id), startDate: "2026-01-05" });
  await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(boarding.id), overrideAmount: 8500, startDate: "2026-01-05" });
  await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(term2.id), startDate: "2026-05-04" });
  // A cancelled assignment from an earlier flow: activeKey is null once
  // CANCELLED (schema-gap closure), so it never blocks re-assignment.
  store.assignments.push({
    id: "asg_cancelled", tenantId: "tnt_demo", schoolId: "sch_demo",
    learnerId: "lrn_amina", feeStructureId: String(oneOff.id), termId: t1,
    customAmountOverride: null, status: "CANCELLED", assignedAt: new Date(),
  });
  return { core, uniform, boarding, term2, oneOff };
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("round2 collapses float drift and validators accept a full valid payload", () => {
  assert.equal(round2(0.1 + 0.2), 0.3);
  assert.equal(round2(25000.75), 25000.75);
  assert.equal(round2(5), 5);

  const category = validateFeeCategoryInput({ code: "MOT/2026", name: "Motivation Fee", description: "Annual prize fund" });
  assert.equal(category.ok, true);
  if (category.ok) assert.equal(category.value.code, "MOT/2026");

  const structure = validateFeeStructureInput({ name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue", campusId: "cmp_main", notes: "Includes lunch programme" });
  assert.equal(structure.ok, true);

  const item = validateFeeStructureItemInput({ name: "Tuition", amount: 12000.50, sortOrder: 2, isMandatory: true });
  assert.equal(item.ok, true);
  if (item.ok) assert.equal(item.value.amount, 12000.5);

  const assignment = validateFeeAssignmentInput({ learnerId: "lrn_amina", feeStructureId: "fs_1", overrideAmount: 8500, startDate: "2026-01-05", endDate: "2026-04-03" });
  assert.equal(assignment.ok, true);
});

test("validators reject bad codes, overlong names, malformed amounts and inverted dates", () => {
  const fields = (result: { ok: boolean; errors?: Array<{ field: string }> }) =>
    (result.ok ? [] : (result.errors ?? []).map((e) => e.field));

  const category = validateFeeCategoryInput({ code: "TUITION FEE", name: "x".repeat(81) });
  assert.deepEqual(fields(category).sort(), ["code", "name"]);

  const structure = validateFeeStructureInput({ name: "y".repeat(101), termId: "", classGroupId: "" });
  assert.deepEqual(fields(structure).sort(), ["classGroupId", "name", "termId"]);

  const item = validateFeeStructureItemInput({ name: "Tuition", amount: 12000.505, sortOrder: -1 });
  assert.ok(fields(item).includes("amount"));
  assert.ok(fields(item).includes("sortOrder"));
  assert.ok(fields(validateFeeStructureItemInput({ name: "Tuition", amount: -500 })).includes("amount"));
  assert.ok(fields(validateFeeStructureItemInput({ name: "Tuition", amount: 1.5, sortOrder: 1.5 })).includes("sortOrder"));
  assert.ok(fields(validateFeeStructureItemInput({ name: "Tuition", amount: "100" as never })).includes("amount"));

  const assignment = validateFeeAssignmentInput({
    learnerId: "lrn_amina", feeStructureId: "fs_1",
    overrideAmount: 10.999, startDate: "2026-01-31", endDate: "2026-01-01",
  });
  const assignmentFields = fields(assignment);
  assert.ok(assignmentFields.includes("overrideAmount"));
  assert.ok(assignmentFields.includes("endDate"));
  assert.ok(fields(validateFeeAssignmentInput({ learnerId: "lrn_amina", feeStructureId: "fs_1", startDate: "" })).includes("startDate"));
});

// ── Service checks ───────────────────────────────────────────────────────────

test("happy path: category → structure → items → assignment, audits written and total recomputed", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const category = await createFeeCategory(ctx, db, { code: "GEN", name: "General Fees" });
  assert.equal(category.isActive, true);

  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });
  assert.equal(structure.academicYearId, "ayr_2026"); // derived from the term
  assert.equal(structure.educationLevelId, "edu_g4"); // derived from the class
  assert.equal(structure.totalAmount, 0);
  assert.equal(structure.boardingType, "BOTH");

  await addStructureItem(ctx, db, String(structure.id), { name: "Tuition", amount: 12000.50, sortOrder: 1 });
  const item2 = await addStructureItem(ctx, db, String(structure.id), { name: "Activity", amount: 3000.25, feeCategoryId: String(category.id) });
  assert.equal(item2.structureTotalAmount, 15000.75);

  const assignment = await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-01-05" });
  assert.equal(assignment.status, "ACTIVE");
  assert.equal(assignment.termId, "term_2026_t1");
  assert.equal(assignment.customAmountOverride, null);

  const stored = store.feeStructures[0];
  assert.equal(stored?.totalAmount, 15000.75);
  assert.equal(store.items.length, 2);
  assert.equal(store.assignments.length, 1);

  assert.deepEqual(store.audit.map((a) => a.action), [
    "finance.fee_category_created",
    "finance.fee_structure_created",
    "finance.fee_structure_item_added",
    "finance.fee_structure_item_added",
    "finance.fee_assignment_created",
  ]);
  assert.ok(store.audit.every((a) => a.actorUserId === "usr_admin" && a.tenantId === "tnt_demo"));
  const assignmentAudit = store.audit.find((a) => a.action === "finance.fee_assignment_created");
  assert.equal((assignmentAudit?.afterData as { validityStart?: string }).validityStart, "2026-01-05");
});

test("missing finance.fees.manage permission is denied before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set(["finance.invoices.view"]) });

  await assert.rejects(() => createFeeCategory(ctx, db, { code: "GEN", name: "General Fees" }), ForbiddenError);
  await assert.rejects(
    () => createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" }),
    ForbiddenError,
  );
  await assert.rejects(
    () => assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: "fs_1", startDate: "2026-01-05" }),
    ForbiddenError,
  );
  await assert.rejects(() => listStructures(ctx, db, {}), ForbiddenError);
  await assert.rejects(() => computeLearnerTermCharges(ctx, db, { learnerId: "lrn_amina", termId: "term_2026_t1" }), ForbiddenError);

  assert.equal(store.feeCategories.length, 0);
  assert.equal(store.feeStructures.length, 0);
  assert.equal(store.assignments.length, 0);
  assert.equal(store.audit.length, 0);
});

test("duplicate structure name for the same class+term conflicts; other terms and classes are fine", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const input = { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" };
  await createFeeStructure(ctx, db, input);

  await assert.rejects(() => createFeeStructure(ctx, db, input), ConflictError);
  assert.equal(store.feeStructures.length, 1); // nothing persisted for the clash

  await createFeeStructure(ctx, db, { ...input, termId: "term_2026_t2" }); // other term
  await createFeeStructure(ctx, db, { ...input, classGroupId: "cls_g4_green" }); // other class
  assert.equal(store.feeStructures.length, 3);
});

test("duplicate fee category code conflicts within the school but not across tenants", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await createFeeCategory(buildContext(), db, { code: "GEN", name: "General Fees" });

  await assert.rejects(
    () => createFeeCategory(buildContext(), db, { code: "GEN", name: "General Charges" }),
    ConflictError,
  );

  const rival = await createFeeCategory(rivalContext(), db, { code: "GEN", name: "Rival General" });
  assert.equal(rival.code, "GEN"); // per-tenant namespace
  assert.equal(store.feeCategories.length, 2);
});

test("cross-tenant structure read is CROSS_TENANT_BLOCKED and writes nothing", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const rivalStructure = await createFeeStructure(rivalContext(), db, {
    name: "Rival Grade 4 Term 1", termId: "term_rival_t1", classGroupId: "cls_rival",
  });

  await assert.rejects(
    () => addStructureItem(buildContext(), db, String(rivalStructure.id), { name: "Tuition", amount: 5000 }),
    CrossTenantAccessError,
  );
  assert.equal(store.items.length, 0);
  assert.equal(store.audit.filter((a) => a.entityType === "FeeStructureItem").length, 0);
});

test("unknown term, class or learner surface NOT_FOUND before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  await assert.rejects(
    () => createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_ghost", classGroupId: "cls_g4_blue" }),
    NotFoundError,
  );
  await assert.rejects(
    () => createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_ghost" }),
    NotFoundError,
  );
  await assert.rejects(
    () => assignFeeToLearner(ctx, db, { learnerId: "lrn_ghost", feeStructureId: "fs_1", startDate: "2026-01-05" }),
    NotFoundError,
  );

  assert.equal(store.feeStructures.length, 0);
  assert.equal(store.assignments.length, 0);
  assert.equal(store.audit.length, 0);
});

test("addStructureItem rejects 3-decimal and negative amounts before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });

  await assert.rejects(
    () => addStructureItem(ctx, db, String(structure.id), { name: "Tuition", amount: 12000.505 }),
    ValidationError,
  );
  await assert.rejects(
    () => addStructureItem(ctx, db, String(structure.id), { name: "Tuition", amount: -500 }),
    ValidationError,
  );

  try {
    await addStructureItem(ctx, db, String(structure.id), { name: "Tuition", amount: 12000.505 });
    assert.fail("expected ValidationError");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.equal(e.fieldErrors?.[0]?.field, "amount");
  }
  assert.equal(store.items.length, 0);
  assert.equal(store.audit.filter((a) => a.entityType === "FeeStructureItem").length, 0);
});

test("assignFeeToLearner rejects a negative override and inverted validity dates", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });

  await assert.rejects(
    () => assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), overrideAmount: -1, startDate: "2026-01-05" }),
    ValidationError,
  );
  await assert.rejects(
    () => assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-02-01", endDate: "2026-01-31" }),
    ValidationError,
  );

  assert.equal(store.assignments.length, 0);
  assert.equal(store.audit.filter((a) => a.action === "finance.fee_assignment_created").length, 0);
});

test("duplicate ACTIVE assignment for the same learner+structure conflicts", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });
  await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-01-05" });

  await assert.rejects(
    () => assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-01-05" }),
    ConflictError,
  );
  assert.equal(store.assignments.length, 1);
  assert.equal(store.audit.filter((a) => a.action === "finance.fee_assignment_created").length, 1);

  // A different learner can take the same structure.
  await assignFeeToLearner(ctx, db, { learnerId: "lrn_brian", feeStructureId: String(structure.id), startDate: "2026-01-05" });
  assert.equal(store.assignments.length, 2);
});

test("computeLearnerTermCharges returns exact lines and total for the term", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const { boarding, term2 } = await seedChargesFixture(store, db);

  const charges = await computeLearnerTermCharges(buildContext(), db, { learnerId: "lrn_amina", termId: "term_2026_t1" });

  // Structure totals were recomputed as items were added.
  assert.equal(store.feeStructures[0]?.totalAmount, 15000.75);
  assert.equal(store.feeStructures[1]?.totalAmount, 1500);
  assert.equal(store.feeStructures[2]?.totalAmount, 8000);
  assert.equal(store.feeStructures.find((s) => s.id === String(term2.id))?.totalAmount, 9999);

  assert.deepEqual(charges.lines, [
    { description: "Tuition", amount: 12000.5 },
    { description: "Activity", amount: 3000.25 },
    { description: "Uniform Pack", amount: 1500 },
    { description: "Grade 4 Term 1 Boarding", amount: 8500 }, // override replaces items
  ]);
  assert.equal(charges.total, 25000.75);
  assert.equal(charges.currency, "KES");
  assert.ok(!charges.lines.some((l) => l.description === "Boarding & Meals" || l.description === "One-off Levy" || l.description === "Term 2 Tuition"));

  const term2Charges = await computeLearnerTermCharges(buildContext(), db, { learnerId: "lrn_amina", termId: "term_2026_t2" });
  assert.deepEqual(term2Charges.lines, [{ description: "Term 2 Tuition", amount: 9999 }]);
  assert.equal(term2Charges.total, 9999);
  assert.ok(String(boarding.id).length > 0); // fixture sanity
});

test("override replaces item lines with a single structure-named line", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Boarding", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });
  await addStructureItem(ctx, db, String(structure.id), { name: "Boarding & Meals", amount: 8000 });
  await addStructureItem(ctx, db, String(structure.id), { name: "Laundry", amount: 1200 });
  await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), overrideAmount: 8500, startDate: "2026-01-05" });

  const charges = await computeLearnerTermCharges(ctx, db, { learnerId: "lrn_amina", termId: "term_2026_t1" });
  assert.deepEqual(charges.lines, [{ description: "Grade 4 Term 1 Boarding", amount: 8500 }]);
  assert.equal(charges.total, 8500);
});

test("lists are tenant-scoped, filterable and paginate like the learners module", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  await seedChargesFixture(store, db); // 5 demo structures, 4 active demo assignments
  await createFeeStructure(rivalContext(), db, { name: "Rival Grade 4 Term 1", termId: "term_rival_t1", classGroupId: "cls_rival" });
  await assignFeeToLearner(rivalContext(), db, { learnerId: "lrn_rival", feeStructureId: String(store.feeStructures[5]?.id), startDate: "2026-01-05" });

  const mine = await listStructures(ctx, db, {});
  assert.equal(mine.total, 5);
  const rivalList = await listStructures(rivalContext(), db, {});
  assert.equal(rivalList.total, 1);

  const term1Only = await listStructures(ctx, db, { termId: "term_2026_t1" });
  assert.equal(term1Only.total, 4);

  const assignments = await listAssignments(ctx, db, {});
  assert.equal(assignments.total, 5); // 4 ACTIVE + 1 CANCELLED fixture row
  const rivalAssignments = await listAssignments(rivalContext(), db, {});
  assert.equal(rivalAssignments.total, 1);
  assert.equal((await listAssignments(ctx, db, { learnerId: "lrn_rival" })).total, 0); // rival learner invisible
  assert.equal((await listAssignments(ctx, db, { status: "CANCELLED" })).total, 1);
  assert.equal((await listAssignments(ctx, db, { status: "ACTIVE" })).total, 4);

  const paged = await listStructures(ctx, db, { page: 2, pageSize: 2 });
  assert.equal(paged.page, 2);
  assert.equal(paged.pageSize, 2);
  assert.equal(paged.rows.length, 2);
  const oversized = await listStructures(ctx, db, { page: 0, pageSize: 500 });
  assert.equal(oversized.page, 1);
  assert.equal(oversized.pageSize, 100);
});

test("computeLearnerTermCharges handles empty results, unknown ids and cross-tenant learners", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const empty = await computeLearnerTermCharges(ctx, db, { learnerId: "lrn_brian", termId: "term_2026_t1" });
  assert.deepEqual(empty.lines, []);
  assert.equal(empty.total, 0);

  await assert.rejects(() => computeLearnerTermCharges(ctx, db, { learnerId: "lrn_ghost", termId: "term_2026_t1" }), NotFoundError);
  await assert.rejects(() => computeLearnerTermCharges(ctx, db, { learnerId: "lrn_amina", termId: "term_ghost" }), NotFoundError);
  await assert.rejects(() => computeLearnerTermCharges(ctx, db, { learnerId: "lrn_rival", termId: "term_2026_t1" }), CrossTenantAccessError);
  await assert.rejects(
    () => computeLearnerTermCharges(ctx, db, { learnerId: "", termId: "term_2026_t1" }),
    ValidationError,
  );
});

// ── Schema-gap closure: active-only assignment uniqueness + cancel ──────────

test("activeKey backstop: create sets it, cancel nulls it, re-assignment succeeds", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });
  const first = await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-01-05", endDate: "2026-04-03" });
  const stored = store.assignments[0];
  assert.equal(stored?.status, "ACTIVE");
  assert.equal(stored?.activeKey, `tnt_demo:lrn_amina:${structure.id}`);
  assert.equal(stored?.startDate, "2026-01-05");
  assert.equal(stored?.endDate, "2026-04-03");

  const cancelled = await cancelFeeAssignment(ctx, db, String(first.id));
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(stored?.status, "CANCELLED");
  assert.equal(stored?.activeKey, null);

  // Re-assignment after cancel succeeds — the old pair-unique dead-ended here.
  const re = await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-04-20" });
  assert.equal(re.status, "ACTIVE");
  assert.notEqual(store.assignments.filter((a) => a.learnerId === "lrn_amina").length, 1);

  assert.ok(store.audit.some((a) => a.action === "finance.fee_assignment_cancelled"));
  const cancelAudit = store.audit.find((a) => a.action === "finance.fee_assignment_cancelled");
  assert.equal((cancelAudit?.afterData as { status?: string } | undefined)?.status, "CANCELLED");
});

test("cancelFeeAssignment: unknown → NOT_FOUND, rival tenant → blocked, double cancel → CONFLICT, missing permission → denied", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const structure = await createFeeStructure(ctx, db, { name: "Grade 4 Term 1 Core", termId: "term_2026_t1", classGroupId: "cls_g4_blue" });
  const assignment = await assignFeeToLearner(ctx, db, { learnerId: "lrn_amina", feeStructureId: String(structure.id), startDate: "2026-01-05" });

  await assert.rejects(() => cancelFeeAssignment(ctx, db, "asg_ghost"), NotFoundError);
  await assert.rejects(() => cancelFeeAssignment(ctx, db, ""), ValidationError);
  await assert.rejects(() => cancelFeeAssignment(rivalContext(), db, String(assignment.id)), CrossTenantAccessError);
  await cancelFeeAssignment(ctx, db, String(assignment.id));
  await assert.rejects(() => cancelFeeAssignment(ctx, db, String(assignment.id)), ConflictError);
  await assert.rejects(
    () => cancelFeeAssignment(buildContext({ permissions: new Set(["finance.invoices.view"]) }), db, String(assignment.id)),
    ForbiddenError,
  );
});
