/**
 * SchoolManSys - school-structure service unit tests with an in-memory
 * SchoolStructureDb (the mock doubles as the adapter contract in CONTRACT.md).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/school-structure.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConflictError, CrossTenantAccessError, ForbiddenError, NotFoundError, ValidationError } from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  createAcademicYear,
  createClass,
  createEducationLevel,
  createLearningArea,
  createTerm,
  listTimetable,
  setCurrentAcademicYear,
  setCurrentTerm,
  upsertTimetableSlot,
  type AcademicTermRow,
  type AcademicYearRow,
  type AuditEntry,
  type ClassGroupRow,
  type EducationLevelRow,
  type LearningAreaRow,
  type SchoolStructureDb,
  type TimetableSlotRow,
} from "../../src/modules/school-structure/service.ts";
import {
  validateAcademicYearInput,
  validateClassInput,
  validateLearningAreaInput,
  validateTermInput,
  validateTimetableSlotInput,
} from "../../src/modules/school-structure/validators.ts";

// ── In-memory SchoolStructureDb ──────────────────────────────────────────────

interface Store {
  years: Map<string, AcademicYearRow>;
  terms: Map<string, AcademicTermRow>;
  levels: Map<string, EducationLevelRow>;
  classes: Map<string, ClassGroupRow>;
  areas: Map<string, LearningAreaRow>;
  staff: Map<string, { id: string; tenantId: string }>;
  slots: Map<string, TimetableSlotRow>;
  audit: AuditEntry[];
}

function makeStore(): Store {
  return {
    years: new Map(), terms: new Map(), levels: new Map(), classes: new Map(),
    areas: new Map(), slots: new Map(), audit: [],
    staff: new Map([
      ["stf_1", { id: "stf_1", tenantId: "tnt_demo" }],
      ["stf_9", { id: "stf_9", tenantId: "tnt_rival" }],
    ]),
  };
}

/** Half-open overlap: [startA, endA) ∩ [startB, endB) ≠ ∅. Touching is not overlapping. */
function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart < bEnd && bStart < aEnd;
}

function makeDb(store: Store): SchoolStructureDb {
  const counters = { yr: 0, trm: 0, lvl: 0, cls: 0, area: 0, slot: 0 };
  const nextId = (prefix: keyof typeof counters) => `${prefix}_${String(++counters[prefix])}`;
  return {
    async findAcademicYearById(id) { return store.years.get(id) ?? null; },
    async findAcademicYearByCode(tenantId, code) {
      for (const y of store.years.values()) if (y.tenantId === tenantId && y.code === code) return y;
      return null;
    },
    async createAcademicYear(data) {
      // Mirror the schema's @@unique([tenantId, schoolId, code]).
      if (await this.findAcademicYearByCode(data.tenantId, data.code)) {
        throw new Error("UNIQUE_VIOLATION: academic_years.tenantId_schoolId_code");
      }
      const year = { ...data, id: nextId("yr") };
      store.years.set(year.id, year);
      return year;
    },
    async clearCurrentYearFlags(tenantId, schoolId, keepId) {
      for (const y of store.years.values()) {
        if (y.tenantId === tenantId && y.schoolId === schoolId && y.id !== keepId) y.isCurrent = false;
      }
    },
    async setCurrentYearFlag(id, isCurrent) {
      const y = store.years.get(id);
      if (y) y.isCurrent = isCurrent;
    },

    async findTermById(id) { return store.terms.get(id) ?? null; },
    async findTermByCode(tenantId, academicYearId, code) {
      for (const t of store.terms.values()) {
        if (t.tenantId === tenantId && t.academicYearId === academicYearId && t.code === code) return t;
      }
      return null;
    },
    async createTerm(data) {
      // Mirror the schema's @@unique([tenantId, academicYearId, code]).
      if (await this.findTermByCode(data.tenantId, data.academicYearId, data.code)) {
        throw new Error("UNIQUE_VIOLATION: academic_terms.tenantId_academicYearId_code");
      }
      const term = { ...data, id: nextId("trm") };
      store.terms.set(term.id, term);
      return term;
    },
    async clearCurrentTermFlags(tenantId, schoolId, keepId) {
      for (const t of store.terms.values()) {
        if (t.tenantId === tenantId && t.schoolId === schoolId && t.id !== keepId) t.isCurrent = false;
      }
    },
    async setCurrentTermFlag(id, isCurrent) {
      const t = store.terms.get(id);
      if (t) t.isCurrent = isCurrent;
    },

    async findEducationLevel(tenantId, id) {
      const lvl = store.levels.get(id);
      return lvl && lvl.tenantId === tenantId ? { id: lvl.id } : null;
    },
    async findEducationLevelByCode(tenantId, code) {
      for (const l of store.levels.values()) if (l.tenantId === tenantId && l.code === code) return { id: l.id };
      return null;
    },
    async createEducationLevel(data) {
      if (await this.findEducationLevelByCode(data.tenantId, data.code)) {
        throw new Error("UNIQUE_VIOLATION: education_levels.tenantId_schoolId_code");
      }
      const level = { ...data, id: nextId("lvl") };
      store.levels.set(level.id, level);
      return level;
    },

    async findClassGroupById(id) { return store.classes.get(id) ?? null; },
    async findClassGroupByName(tenantId, academicYearId, name) {
      for (const c of store.classes.values()) {
        if (c.tenantId === tenantId && c.academicYearId === academicYearId && c.name === name) return c;
      }
      return null;
    },
    async createClassGroup(data) {
      // Mirror the schema's @@unique([tenantId, schoolId, academicYearId, name]).
      if (await this.findClassGroupByName(data.tenantId, data.academicYearId, data.name)) {
        throw new Error("UNIQUE_VIOLATION: classes.tenantId_schoolId_academicYearId_name");
      }
      const cls = { ...data, id: nextId("cls") };
      store.classes.set(cls.id, cls);
      return cls;
    },

    async findLearningAreaById(id) { return store.areas.get(id) ?? null; },
    async findLearningAreaByCode(tenantId, code) {
      for (const a of store.areas.values()) if (a.tenantId === tenantId && a.code === code) return a;
      return null;
    },
    async createLearningArea(data) {
      if (await this.findLearningAreaByCode(data.tenantId, data.code)) {
        throw new Error("UNIQUE_VIOLATION: learning_areas.tenantId_schoolId_code");
      }
      const area = { ...data, id: nextId("area") };
      store.areas.set(area.id, area);
      return area;
    },

    async findStaff(tenantId, staffId) {
      const s = store.staff.get(staffId);
      return s && s.tenantId === tenantId ? { id: s.id } : null;
    },

    async findTimetableSlotById(id) { return store.slots.get(id) ?? null; },
    async findOverlappingSlots(query) {
      return Array.from(store.slots.values()).filter((s) =>
        s.tenantId === query.tenantId
        && s.termId === query.termId
        && s.dayOfWeek === query.dayOfWeek
        && s.id !== query.excludeSlotId
        && overlaps(s.startTime, s.endTime, query.startTime, query.endTime)
        && (!query.classGroupId || s.classGroupId === query.classGroupId)
        && (!query.staffId || s.staffId === query.staffId));
    },
    async createTimetableSlot(data) {
      // Mirror the schema's @@unique([tenantId, termId, classGroupId, dayOfWeek, startTime]).
      for (const s of store.slots.values()) {
        if (s.tenantId === data.tenantId && s.termId === data.termId
          && s.classGroupId === data.classGroupId && s.dayOfWeek === data.dayOfWeek
          && s.startTime === data.startTime) {
          throw new Error("UNIQUE_VIOLATION: timetable_slots.tenantId_termId_classGroupId_dayOfWeek_startTime");
        }
      }
      const slot = { ...data, id: nextId("slot") };
      store.slots.set(slot.id, slot);
      return slot;
    },
    async updateTimetableSlot(id, data) {
      const slot = store.slots.get(id);
      if (!slot) throw new Error("UNIQUE_VIOLATION: missing slot row");
      Object.assign(slot, data);
      return slot;
    },
    async listTimetableSlots(where) {
      return Array.from(store.slots.values()).filter((s) =>
        s.tenantId === where.tenantId
        && (!where.termId || s.termId === where.termId)
        && (!where.classGroupId || s.classGroupId === where.classGroupId));
    },

    async writeAudit(entry) { store.audit.push(entry); },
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
    permissions: new Set([
      "school.settings.view", "school.years.manage", "school.classes.manage",
      "school.learningareas.manage", "school.timetable.manage",
    ]),
    ipAddress: "10.0.0.1",
    userAgent: "school-structure-tests",
    ...overrides,
  };
}

// ── Shared fixtures ──────────────────────────────────────────────────────────

const yearInput = { code: "2026", name: "2026 Academic Year", startDate: "2026-01-05", endDate: "2026-12-18" };
const termInput = { academicYearId: "", code: "2026-T1", name: "Term 1", startDate: "2026-01-05", endDate: "2026-04-03" };
const levelInput = { code: "G4", name: "Grade 4", sequence: 5 };
const classInput = { name: "Grade 4 - Blue", academicYearId: "", educationLevelId: "", stream: "Blue", capacity: 45 };
const areaInput = { code: "MATH-G4", name: "Mathematics", educationLevelId: "", isCore: true };

/** Happy path: year → term → level → class → area → slot (the setup wizard order). */
async function seedStructure(db: SchoolStructureDb) {
  const ctx = buildContext();
  const year = await createAcademicYear(ctx, db, yearInput);
  const term = await createTerm(ctx, db, { ...termInput, academicYearId: String(year.id) });
  const level = await createEducationLevel(ctx, db, levelInput);
  const cls = await createClass(ctx, db, { ...classInput, academicYearId: String(year.id), educationLevelId: String(level.id) });
  const area = await createLearningArea(ctx, db, { ...areaInput, educationLevelId: String(level.id) });
  const slot = await upsertTimetableSlot(ctx, db, {
    termId: String(term.id), classGroupId: String(cls.id), learningAreaId: String(area.id),
    staffId: "stf_1", dayOfWeek: 1, startTime: "08:00", endTime: "09:00", classroom: "B2",
  });
  return {
    yearId: String(year.id), termId: String(term.id), levelId: String(level.id),
    classId: String(cls.id), areaId: String(area.id), slotId: String(slot.id),
  };
}

function seedRivalRows(store: Store): void {
  store.years.set("yr_9", {
    id: "yr_9", tenantId: "tnt_rival", schoolId: "sch_rival", code: "2026", name: "Rival 2026",
    startDate: new Date("2026-01-05T00:00:00Z"), endDate: new Date("2026-12-18T00:00:00Z"),
    status: "PLANNED", isCurrent: false,
  });
  store.terms.set("trm_9", {
    id: "trm_9", tenantId: "tnt_rival", schoolId: "sch_rival", academicYearId: "yr_9", code: "2026-T1",
    name: "Rival Term 1", startDate: new Date("2026-01-05T00:00:00Z"), endDate: new Date("2026-04-03T00:00:00Z"),
    status: "PLANNED", isCurrent: false,
  });
  store.slots.set("slot_9", {
    id: "slot_9", tenantId: "tnt_rival", schoolId: "sch_rival", termId: "trm_9", classGroupId: "cls_9",
    learningAreaId: "area_9", staffId: null, dayOfWeek: 2, startTime: "10:00", endTime: "11:00", classroom: null,
  });
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("academic year validator: 4-digit code and strictly increasing dates", () => {
  const good = validateAcademicYearInput(yearInput);
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.value.startDate.getUTCFullYear(), 2026);

  for (const bad of [
    { ...yearInput, code: "26" },
    { ...yearInput, code: "202A" },
    { ...yearInput, startDate: "2026/01/05" },
    { ...yearInput, startDate: "2026-12-18", endDate: "2026-12-18" }, // equal → not strictly after
    { ...yearInput, startDate: "2026-12-18", endDate: "2026-01-05" }, // reversed
  ]) {
    const result = validateAcademicYearInput(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
  }
});

test("term validator: dates must sit inside the parent year window", () => {
  const parentYear = {
    code: "2026",
    startDate: new Date("2026-01-05T00:00:00Z"),
    endDate: new Date("2026-12-18T00:00:00Z"),
  };
  const inside = validateTermInput({ ...termInput, academicYearId: "yr_1" }, parentYear);
  assert.equal(inside.ok, true);

  const startsEarly = validateTermInput({
    ...termInput, academicYearId: "yr_1", startDate: "2025-12-28", endDate: "2026-04-03",
  }, parentYear);
  assert.equal(startsEarly.ok, false);
  if (!startsEarly.ok) assert.ok(startsEarly.errors.some((e) => e.field === "startDate"));

  const endsLate = validateTermInput({
    ...termInput, academicYearId: "yr_1", startDate: "2026-09-01", endDate: "2027-01-10",
  }, parentYear);
  assert.equal(endsLate.ok, false);
  if (!endsLate.ok) assert.ok(endsLate.errors.some((e) => e.field === "endDate"));
});

test("timetable slot validator: HH:mm order, day 1-5 or 7, optional classroom", () => {
  const good = validateTimetableSlotInput({
    termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1",
    dayOfWeek: 7, startTime: "08:00", endTime: "09:00", // Saturday schools allowed
  });
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.value.dayOfWeek, 7);

  for (const bad of [
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 1, startTime: "8:00", endTime: "09:00" },
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 1, startTime: "08:00", endTime: "09:60" },
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 1, startTime: "09:00", endTime: "09:00" }, // empty interval
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 1, startTime: "10:00", endTime: "09:00" },
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 6, startTime: "08:00", endTime: "09:00" }, // 6 unused
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 8, startTime: "08:00", endTime: "09:00" },
    { termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 2.5, startTime: "08:00", endTime: "09:00" },
    { termId: "", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 1, startTime: "08:00", endTime: "09:00" },
  ] as const) {
    const result = validateTimetableSlotInput(bad);
    assert.equal(result.ok, false, JSON.stringify(bad));
  }
});

test("class and learning-area validators: name/capacity/isCore rules", () => {
  const badClass = validateClassInput({
    name: "x".repeat(61), academicYearId: "yr_1", educationLevelId: "", capacity: 201,
  });
  assert.equal(badClass.ok, false);
  if (!badClass.ok) {
    assert.ok(badClass.errors.some((e) => e.field === "name"));
    assert.ok(badClass.errors.some((e) => e.field === "educationLevelId"));
    assert.ok(badClass.errors.some((e) => e.field === "capacity"));
  }
  assert.equal(validateClassInput({ ...classInput, academicYearId: "yr_1", educationLevelId: "lvl_1", capacity: 0 }).ok, false);
  assert.equal(validateClassInput({ ...classInput, academicYearId: "yr_1", educationLevelId: "lvl_1", capacity: 45.5 }).ok, false);
  const goodClass = validateClassInput({ ...classInput, academicYearId: "yr_1", educationLevelId: "lvl_1" });
  assert.equal(goodClass.ok, true); // capacity and stream optional

  const goodArea = validateLearningAreaInput({ code: "ENG-G4", name: "English" });
  assert.equal(goodArea.ok, true);
  if (goodArea.ok) assert.equal(goodArea.value.isCore, true); // schema default
  assert.equal(validateLearningAreaInput({ code: "X", name: "X", isCore: "yes" as never }).ok, false);
  assert.equal(validateLearningAreaInput({ code: "", name: "X" }).ok, false);
});

// ── Service checks ───────────────────────────────────────────────────────────

test("happy path year→term→level→class→area→slot writes one audit per state change", async () => {
  const store = makeStore();
  const db = makeDb(store);

  const seeded = await seedStructure(db);

  assert.deepEqual(store.audit.map((a) => a.action), [
    "school.year_created", "school.term_created", "school.education_level_created",
    "school.class_created", "school.learning_area_created", "school.timetable_slot_created",
  ]);
  assert.equal(store.audit[0]?.entityType, "AcademicYear");
  assert.equal(store.audit[0]?.actorUserId, "usr_admin");
  assert.equal(store.audit[5]?.entityType, "TimetableSlot");

  const year = store.years.get(seeded.yearId);
  assert.equal(year?.status, "PLANNED");
  assert.equal(year?.isCurrent, false);
  const term = store.terms.get(seeded.termId);
  assert.equal(term?.academicYearId, seeded.yearId);
  const slot = store.slots.get(seeded.slotId);
  assert.equal(slot?.staffId, "stf_1");
  assert.equal(slot?.classGroupId, seeded.classId);
});

test("permission denied before any write for every mutating operation", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext({ permissions: new Set(["school.settings.view"]) });

  await assert.rejects(() => createAcademicYear(ctx, db, yearInput), ForbiddenError);
  await assert.rejects(() => createTerm(ctx, db, termInput), ForbiddenError);
  await assert.rejects(() => setCurrentAcademicYear(ctx, db, "yr_1"), ForbiddenError);
  await assert.rejects(() => setCurrentTerm(ctx, db, "trm_1"), ForbiddenError);
  await assert.rejects(() => createEducationLevel(ctx, db, levelInput), ForbiddenError);
  await assert.rejects(() => createClass(ctx, db, classInput), ForbiddenError);
  await assert.rejects(() => createLearningArea(ctx, db, areaInput), ForbiddenError);
  await assert.rejects(() => upsertTimetableSlot(ctx, db, {
    termId: "trm_1", classGroupId: "cls_1", learningAreaId: "area_1", dayOfWeek: 1, startTime: "08:00", endTime: "09:00",
  }), ForbiddenError);
  await assert.rejects(() => listTimetable(buildContext({ permissions: new Set([]) }), db, {}), ForbiddenError);

  assert.equal(store.years.size, 0);
  assert.equal(store.terms.size, 0);
  assert.equal(store.classes.size, 0);
  assert.equal(store.areas.size, 0);
  assert.equal(store.slots.size, 0);
  assert.equal(store.audit.length, 0);
});

test("cross-tenant by-id access is blocked with CROSS_TENANT_BLOCKED", async () => {
  const store = makeStore();
  seedRivalRows(store);
  const db = makeDb(store);
  const seeded = await seedStructure(db);
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });

  // Demo admin touching the rival's rows.
  await assert.rejects(() => setCurrentAcademicYear(buildContext(), db, "yr_9"), CrossTenantAccessError);
  await assert.rejects(() => setCurrentTerm(buildContext(), db, "trm_9"), CrossTenantAccessError);
  await assert.rejects(() => createTerm(buildContext(), db, { ...termInput, academicYearId: "yr_9" }), CrossTenantAccessError);
  await assert.rejects(() => upsertTimetableSlot(buildContext(), db, {
    slotId: "slot_9", termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    dayOfWeek: 3, startTime: "10:00", endTime: "11:00",
  }), CrossTenantAccessError);

  // The rival admin touching demo rows.
  await assert.rejects(() => setCurrentAcademicYear(rival, db, seeded.yearId), CrossTenantAccessError);
  await assert.rejects(() => setCurrentTerm(rival, db, seeded.termId), CrossTenantAccessError);

  // Unknown ids stay NOT_FOUND (never leak existence).
  await assert.rejects(() => setCurrentAcademicYear(buildContext(), db, "yr_missing"), NotFoundError);
  assert.equal(store.years.get("yr_9")?.isCurrent, false); // nothing mutated
});

test("duplicate year code, term code, class name per year and area code conflict", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const seeded = await seedStructure(db);

  await assert.rejects(() => createAcademicYear(buildContext(), db, yearInput), ConflictError);
  await assert.rejects(() => createTerm(buildContext(), db, { ...termInput, academicYearId: seeded.yearId }), ConflictError);
  await assert.rejects(() => createClass(buildContext(), db, {
    ...classInput, academicYearId: seeded.yearId, educationLevelId: seeded.levelId,
  }), ConflictError);
  await assert.rejects(() => createLearningArea(buildContext(), db, areaInput), ConflictError);
  await assert.rejects(() => createEducationLevel(buildContext(), db, levelInput), ConflictError);

  // Same class name under a DIFFERENT academic year is fine (classes recur yearly).
  const nextYear = await createAcademicYear(buildContext(), db, {
    code: "2027", name: "2027 Academic Year", startDate: "2027-01-04", endDate: "2027-12-17",
  });
  const recurring = await createClass(buildContext(), db, {
    ...classInput, academicYearId: String(nextYear.id), educationLevelId: seeded.levelId,
  });
  assert.ok(String(recurring.id));
  assert.equal(store.classes.size, 2);
});

test("setCurrentAcademicYear leaves exactly one current year for the school", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const y2026 = await createAcademicYear(buildContext(), db, yearInput);
  const y2027 = await createAcademicYear(buildContext(), db, {
    code: "2027", name: "2027", startDate: "2027-01-04", endDate: "2027-12-17",
  });
  const y2028 = await createAcademicYear(buildContext(), db, {
    code: "2028", name: "2028", startDate: "2028-01-03", endDate: "2028-12-15",
  });

  await setCurrentAcademicYear(buildContext(), db, String(y2027.id));
  assert.equal(store.years.get(String(y2027.id))?.isCurrent, true);
  assert.equal([...store.years.values()].filter((y) => y.isCurrent).length, 1);

  await setCurrentAcademicYear(buildContext(), db, String(y2028.id));
  assert.equal(store.years.get(String(y2027.id))?.isCurrent, false); // cleared
  assert.equal([...store.years.values()].filter((y) => y.isCurrent).length, 1);
  assert.equal(store.audit.filter((a) => a.action === "school.current_period_set").length, 2);
});

test("setCurrentTerm leaves exactly one current term for the school", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const year = await createAcademicYear(buildContext(), db, yearInput);
  const t1 = await createTerm(buildContext(), db, { ...termInput, academicYearId: String(year.id) });
  const t2 = await createTerm(buildContext(), db, {
    academicYearId: String(year.id), code: "2026-T2", name: "Term 2",
    startDate: "2026-05-04", endDate: "2026-08-07",
  });

  await setCurrentTerm(buildContext(), db, String(t1.id));
  await setCurrentTerm(buildContext(), db, String(t2.id));

  assert.equal(store.terms.get(String(t1.id))?.isCurrent, false);
  assert.equal(store.terms.get(String(t2.id))?.isCurrent, true);
  assert.equal([...store.terms.values()].filter((t) => t.isCurrent).length, 1);
  // Setting a term never touches year flags.
  assert.equal(store.years.get(String(year.id))?.isCurrent, false);
});

test("createTerm rejects dates outside the year window and unknown years", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const year = await createAcademicYear(buildContext(), db, yearInput);

  try {
    await createTerm(buildContext(), db, {
      ...termInput, academicYearId: String(year.id), startDate: "2025-12-28", endDate: "2026-04-03",
    });
    assert.fail("expected ValidationError for a startDate before the year window");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.ok(e.fieldErrors?.some((f) => f.field === "startDate"));
  }

  try {
    await createTerm(buildContext(), db, {
      ...termInput, academicYearId: String(year.id), startDate: "2026-09-01", endDate: "2027-02-01",
    });
    assert.fail("expected ValidationError for a late endDate");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.ok(e.fieldErrors?.some((f) => f.field === "endDate"));
  }
  assert.equal(store.terms.size, 0);

  await assert.rejects(() => createTerm(buildContext(), db, { ...termInput, academicYearId: "yr_missing" }), NotFoundError);
});

test("same class overlapping slot conflicts: exact duplicate, partial and contained", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const seeded = await seedStructure(db);

  const clash = (startTime: string, endTime: string) => upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    dayOfWeek: 1, startTime, endTime,
  });

  await assert.rejects(() => clash("08:00", "09:00"), ConflictError); // exact duplicate
  await assert.rejects(() => clash("08:30", "09:30"), ConflictError); // partial overlap
  await assert.rejects(() => clash("08:10", "08:50"), ConflictError); // contained
  assert.equal(store.slots.size, 1); // nothing persisted for the clashes
});

test("same staff double-booked across different classes conflicts", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const seeded = await seedStructure(db);
  const otherClass = await createClass(buildContext(), db, {
    name: "Grade 4 - Green", academicYearId: seeded.yearId, educationLevelId: seeded.levelId,
  });

  // stf_1 already teaches the seeded slot Mon 08:00-09:00 in Grade 4 - Blue.
  await assert.rejects(() => upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: String(otherClass.id), learningAreaId: seeded.areaId,
    staffId: "stf_1", dayOfWeek: 1, startTime: "08:00", endTime: "09:00",
  }), ConflictError);

  // Same teacher, different day: fine.
  const ok = await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: String(otherClass.id), learningAreaId: seeded.areaId,
    staffId: "stf_1", dayOfWeek: 2, startTime: "08:00", endTime: "09:00",
  });
  assert.ok(String(ok.id));
  assert.equal(store.slots.size, 2);
});

test("touching boundaries and gaps on the same day are allowed (half-open intervals)", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const seeded = await seedStructure(db); // Mon 08:00-09:00

  // 09:00-10:00 touches the seeded slot's end; 07:00-08:00 touches its start.
  const after = await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    dayOfWeek: 1, startTime: "09:00", endTime: "10:00",
  });
  const before = await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    dayOfWeek: 1, startTime: "07:00", endTime: "08:00",
  });
  assert.ok(String(after.id) && String(before.id));
  assert.equal(store.slots.size, 3);
});

test("upsert with slotId replaces the slot, excluded from its own overlap scan", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const seeded = await seedStructure(db);

  // Move the existing slot 08:00-09:00 → 08:30-09:30: legal, it replaces itself.
  const moved = await upsertTimetableSlot(buildContext(), db, {
    slotId: seeded.slotId, termId: seeded.termId, classGroupId: seeded.classId,
    learningAreaId: seeded.areaId, staffId: "stf_1", dayOfWeek: 1, startTime: "08:30", endTime: "09:30",
  });
  assert.equal(String(moved.id), seeded.slotId);
  assert.equal(store.slots.get(seeded.slotId)?.startTime, "08:30");
  assert.equal(store.audit.at(-1)?.action, "school.timetable_slot_updated");
  assert.equal(store.slots.size, 1);

  // A second slot cannot then be replaced onto the moved slot's time.
  const second = await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    dayOfWeek: 1, startTime: "10:00", endTime: "11:00",
  });
  await assert.rejects(() => upsertTimetableSlot(buildContext(), db, {
    slotId: String(second.id), termId: seeded.termId, classGroupId: seeded.classId,
    learningAreaId: seeded.areaId, dayOfWeek: 1, startTime: "08:30", endTime: "09:30",
  }), ConflictError);
});

test("listTimetable is tenant-scoped and sorted by dayOfWeek then startTime", async () => {
  const store = makeStore();
  seedRivalRows(store);
  const db = makeDb(store);
  const seeded = await seedStructure(db); // day 1, 08:00

  await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    staffId: "stf_1", dayOfWeek: 3, startTime: "10:00", endTime: "11:00",
  });
  await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    staffId: "stf_1", dayOfWeek: 1, startTime: "07:00", endTime: "08:00", // touches, allowed
  });
  await upsertTimetableSlot(buildContext(), db, {
    termId: seeded.termId, classGroupId: seeded.classId, learningAreaId: seeded.areaId,
    dayOfWeek: 1, startTime: "09:00", endTime: "10:00", // no teacher assigned
  });

  const mine = await listTimetable(buildContext(), db, { termId: seeded.termId, classGroupId: seeded.classId });
  assert.deepEqual(mine.map((s) => [s.dayOfWeek, s.startTime]), [
    [1, "07:00"], [1, "08:00"], [1, "09:00"], [3, "10:00"],
  ]);

  // The rival tenant sees only its own row, never the demo grid.
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });
  const rivalRows = await listTimetable(rival, db, {});
  assert.equal(rivalRows.length, 1);
  assert.equal(rivalRows[0]?.id, "slot_9");

  // Filtering by another class yields nothing for the demo tenant.
  const otherClassRows = await listTimetable(buildContext(), db, { classGroupId: "cls_9" });
  assert.equal(otherClassRows.length, 0);
});
