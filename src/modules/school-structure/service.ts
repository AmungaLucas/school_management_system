/**
 * SchoolManSys - school-structure service (Document 22 §11.3).
 *
 * Academic years/terms (with current-period setting), education levels,
 * classes, learning areas and the weekly timetable with conflict detection.
 * Every function follows the tenancy contract:
 *   1. guard permission from the tenant context
 *   2. validate input (pure validators)
 *   3. scope every query to ctx.tenantId (list) or assert on read/write-by-id
 *   4. write an audit entry for state changes
 *
 * tenantId/schoolId come only from the context — never from input. Database
 * access goes through the SchoolStructureDb interface so the service is
 * unit-testable with an in-memory mock and, in the app, implemented with
 * PrismaClient. Row shapes mirror prisma/schema.prisma models 1:1.
 */
import { ConflictError, NotFoundError, ValidationError } from "../../lib/tenancy/errors.ts";
import { assertSameTenant, requirePermission, scopedTenantWhere } from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";
import {
  validateAcademicYearInput, validateClassInput, validateEducationLevelInput,
  validateLearningAreaInput, validateTermInput, validateTimetableSlotInput,
  type AcademicYearInput, type ClassInput, type EducationLevelInput, type LearningAreaInput,
  type ParentYearWindow, type TermInput, type TimetableSlotInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface AcademicYearRow {
  id: string; tenantId: string; schoolId: string;
  code: string; // e.g. "2026"
  name: string;
  startDate: Date; endDate: Date;
  status: "PLANNED" | "ACTIVE" | "CLOSED";
  isCurrent: boolean;
}

export interface AcademicTermRow {
  id: string; tenantId: string; schoolId: string; academicYearId: string;
  code: string; // e.g. "2026-T1"
  name: string;
  startDate: Date; endDate: Date;
  status: "PLANNED" | "ACTIVE" | "CLOSED";
  isCurrent: boolean;
}

export interface EducationLevelRow {
  id: string; tenantId: string; schoolId: string;
  code: string; name: string; sequence: number; isActive: boolean;
}

export interface ClassGroupRow {
  id: string; tenantId: string; schoolId: string;
  academicYearId: string; educationLevelId: string; campusId?: string | null;
  name: string; // e.g. "Grade 4 - Blue"
  stream?: string | null; capacity?: number | null; classTeacherStaffId?: string | null;
}

export interface LearningAreaRow {
  id: string; tenantId: string; schoolId: string;
  code: string; name: string; educationLevelId?: string | null;
  isCore: boolean; isActive: boolean;
}

export interface TimetableSlotRow {
  id: string; tenantId: string; schoolId: string;
  termId: string; classGroupId: string; learningAreaId: string; staffId?: string | null;
  dayOfWeek: number; // 1=Monday … 5=Friday (7 if Saturday used)
  startTime: string; // "08:00" (HH:mm, school-local)
  endTime: string;
  classroom?: string | null;
}

export interface AuditEntry {
  tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string;
  beforeData?: unknown; afterData?: unknown; ipAddress?: string; userAgent?: string;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

export interface OverlapQuery {
  tenantId: string; termId: string; dayOfWeek: number; startTime: string; endTime: string;
  /** Conflict scope: the class grid, or one teacher's bookings. */
  classGroupId?: string; staffId?: string;
  /** Slot being replaced in the upsert path - never conflicts with itself. */
  excludeSlotId?: string;
}

export interface SchoolStructureDb {
  findAcademicYearById(id: string): Promise<AcademicYearRow | null>;
  findAcademicYearByCode(tenantId: string, code: string): Promise<AcademicYearRow | null>;
  createAcademicYear(data: Omit<AcademicYearRow, "id">): Promise<AcademicYearRow>;
  /** Setup wizard step 1: years of the tenant. */
  listAcademicYears(tenantId: string): Promise<AcademicYearRow[]>;
  /** One call: isCurrent=false on all of the school's years except keepId. */
  clearCurrentYearFlags(tenantId: string, schoolId: string, keepId?: string): Promise<void>;
  setCurrentYearFlag(id: string, isCurrent: boolean): Promise<void>;
  findTermById(id: string): Promise<AcademicTermRow | null>;
  findTermByCode(tenantId: string, academicYearId: string, code: string): Promise<AcademicTermRow | null>;
  createTerm(data: Omit<AcademicTermRow, "id">): Promise<AcademicTermRow>;
  /** Screen pickers: all terms of the tenant (UI wave, 2026-12-07). */
  listTerms(tenantId: string): Promise<AcademicTermRow[]>;
  /** One call: isCurrent=false on all of the school's terms except keepId. */
  clearCurrentTermFlags(tenantId: string, schoolId: string, keepId?: string): Promise<void>;
  setCurrentTermFlag(id: string, isCurrent: boolean): Promise<void>;
  findEducationLevel(tenantId: string, id: string): Promise<{ id: string } | null>;
  findEducationLevelByCode(tenantId: string, code: string): Promise<{ id: string } | null>;
  createEducationLevel(data: Omit<EducationLevelRow, "id">): Promise<EducationLevelRow>;
  /** Setup wizard step 3: levels of the school, by sequence. */
  listEducationLevels(tenantId: string): Promise<EducationLevelRow[]>;
  findClassGroupById(id: string): Promise<ClassGroupRow | null>;
  findClassGroupByName(tenantId: string, academicYearId: string, name: string): Promise<ClassGroupRow | null>;
  createClassGroup(data: Omit<ClassGroupRow, "id">): Promise<ClassGroupRow>;
  /** Screen pickers: class groups of the tenant, optionally scoped to a year. */
  listClassGroups(tenantId: string, academicYearId?: string): Promise<ClassGroupRow[]>;
  findLearningAreaById(id: string): Promise<LearningAreaRow | null>;
  findLearningAreaByCode(tenantId: string, code: string): Promise<LearningAreaRow | null>;
  createLearningArea(data: Omit<LearningAreaRow, "id">): Promise<LearningAreaRow>;
  /** Marks-entry grid columns: active learning areas of the school. */
  listLearningAreas(tenantId: string): Promise<LearningAreaRow[]>;
  findStaff(tenantId: string, staffId: string): Promise<{ id: string } | null>;
  findTimetableSlotById(id: string): Promise<TimetableSlotRow | null>;
  /** Half-open interval scan backing class and staff conflict detection. */
  findOverlappingSlots(query: OverlapQuery): Promise<TimetableSlotRow[]>;
  createTimetableSlot(data: Omit<TimetableSlotRow, "id">): Promise<TimetableSlotRow>;
  updateTimetableSlot(id: string, data: Omit<TimetableSlotRow, "id" | "tenantId" | "schoolId">): Promise<TimetableSlotRow>;
  listTimetableSlots(where: { tenantId: string; classGroupId?: string; termId?: string }): Promise<TimetableSlotRow[]>;
  writeAudit(entry: AuditEntry): Promise<void>;
}

// ── Public snapshots & audit helper ──────────────────────────────────────────

function toYearPublic(y: AcademicYearRow): Record<string, unknown> {
  return { id: y.id, code: y.code, name: y.name, startDate: y.startDate.toISOString(),
    endDate: y.endDate.toISOString(), status: y.status, isCurrent: y.isCurrent };
}

function toTermPublic(t: AcademicTermRow): Record<string, unknown> {
  return { id: t.id, academicYearId: t.academicYearId, code: t.code, name: t.name,
    startDate: t.startDate.toISOString(), endDate: t.endDate.toISOString(),
    status: t.status, isCurrent: t.isCurrent };
}

function toLevelPublic(l: EducationLevelRow): Record<string, unknown> {
  return { id: l.id, code: l.code, name: l.name, sequence: l.sequence, isActive: l.isActive };
}

function toClassPublic(c: ClassGroupRow): Record<string, unknown> {
  return { id: c.id, academicYearId: c.academicYearId, educationLevelId: c.educationLevelId,
    name: c.name, stream: c.stream ?? null, capacity: c.capacity ?? null,
    campusId: c.campusId ?? null, classTeacherStaffId: c.classTeacherStaffId ?? null };
}

function toAreaPublic(a: LearningAreaRow): Record<string, unknown> {
  return { id: a.id, code: a.code, name: a.name, educationLevelId: a.educationLevelId ?? null,
    isCore: a.isCore, isActive: a.isActive };
}

function toSlotPublic(s: TimetableSlotRow): Record<string, unknown> {
  return { id: s.id, termId: s.termId, classGroupId: s.classGroupId, learningAreaId: s.learningAreaId,
    staffId: s.staffId ?? null, dayOfWeek: s.dayOfWeek, startTime: s.startTime,
    endTime: s.endTime, classroom: s.classroom ?? null };
}

function auditSnapshot(ctx: TenantContext, action: string, entityType: string, entityId: string,
  afterData: Record<string, unknown>): AuditEntry {
  return { tenantId: ctx.tenantId, actorUserId: ctx.userId, action, entityType, entityId,
    afterData, ipAddress: ctx.ipAddress, userAgent: ctx.userAgent };
}

// ── Academic years ───────────────────────────────────────────────────────────

export async function createAcademicYear(ctx: TenantContext, db: SchoolStructureDb,
  input: AcademicYearInput): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.years.manage");

  const validation = validateAcademicYearInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const clash = await db.findAcademicYearByCode(ctx.tenantId, data.code);
  if (clash) throw new ConflictError(`Academic year ${data.code} already exists in this school`);

  const year = await db.createAcademicYear({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId,
    code: data.code, name: data.name, startDate: data.startDate, endDate: data.endDate,
    status: "PLANNED", isCurrent: false,
  });
  await db.writeAudit(auditSnapshot(ctx, "school.year_created", "AcademicYear", year.id, toYearPublic(year)));
  return toYearPublic(year);
}

export async function setCurrentAcademicYear(ctx: TenantContext, db: SchoolStructureDb,
  yearId: string): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.years.manage");

  const year = await db.findAcademicYearById(yearId);
  if (!year) throw new NotFoundError("Academic year");
  assertSameTenant(ctx, year.tenantId);

  // One db call clears the school's other years; the adapter should wrap this
  // and the flag update below in a single transaction.
  await db.clearCurrentYearFlags(ctx.tenantId, ctx.schoolId, year.id);
  await db.setCurrentYearFlag(year.id, true);

  await db.writeAudit(auditSnapshot(ctx, "school.current_period_set", "AcademicYear", year.id,
    { code: year.code, name: year.name, isCurrent: true }));
  return toYearPublic({ ...year, isCurrent: true });
}

// ── Academic terms ───────────────────────────────────────────────────────────

export async function createTerm(ctx: TenantContext, db: SchoolStructureDb,
  input: TermInput): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.years.manage");

  // The parent year gates everything: it must exist in the context tenant
  // before term dates can be checked against its window.
  const year = await db.findAcademicYearById(input.academicYearId);
  if (!year) throw new NotFoundError("Academic year");
  assertSameTenant(ctx, year.tenantId);

  const parentYear: ParentYearWindow = { code: year.code, startDate: year.startDate, endDate: year.endDate };
  const validation = validateTermInput(input, parentYear);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const clash = await db.findTermByCode(ctx.tenantId, year.id, data.code);
  if (clash) throw new ConflictError(`Term ${data.code} already exists in academic year ${year.code}`);

  const term = await db.createTerm({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId, academicYearId: year.id,
    code: data.code, name: data.name, startDate: data.startDate, endDate: data.endDate,
    status: "PLANNED", isCurrent: false,
  });
  await db.writeAudit(auditSnapshot(ctx, "school.term_created", "AcademicTerm", term.id, toTermPublic(term)));
  return toTermPublic(term);
}

export async function setCurrentTerm(ctx: TenantContext, db: SchoolStructureDb,
  termId: string): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.years.manage");

  const term = await db.findTermById(termId);
  if (!term) throw new NotFoundError("Academic term");
  assertSameTenant(ctx, term.tenantId);

  await db.clearCurrentTermFlags(ctx.tenantId, ctx.schoolId, term.id);
  await db.setCurrentTermFlag(term.id, true);

  await db.writeAudit(auditSnapshot(ctx, "school.current_period_set", "AcademicTerm", term.id,
    { code: term.code, name: term.name, isCurrent: true }));
  return toTermPublic({ ...term, isCurrent: true });
}

// ── Education levels ─────────────────────────────────────────────────────────

export async function createEducationLevel(ctx: TenantContext, db: SchoolStructureDb,
  input: EducationLevelInput): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.classes.manage");

  const validation = validateEducationLevelInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const clash = await db.findEducationLevelByCode(ctx.tenantId, data.code);
  if (clash) throw new ConflictError(`Education level code ${data.code} is already in use in this school`);

  const level = await db.createEducationLevel({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId,
    code: data.code, name: data.name, sequence: data.sequence, isActive: true,
  });
  await db.writeAudit(auditSnapshot(ctx, "school.education_level_created", "EducationLevel", level.id, toLevelPublic(level)));
  return toLevelPublic(level);
}

// ── Classes ──────────────────────────────────────────────────────────────────

export async function createClass(ctx: TenantContext, db: SchoolStructureDb,
  input: ClassInput): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.classes.manage");

  const validation = validateClassInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const year = await db.findAcademicYearById(data.academicYearId);
  if (!year) throw new NotFoundError("Academic year");
  assertSameTenant(ctx, year.tenantId);

  const level = await db.findEducationLevel(ctx.tenantId, data.educationLevelId);
  if (!level) throw new NotFoundError("Education level");

  // Schema @@unique([tenantId, schoolId, academicYearId, name]).
  const clash = await db.findClassGroupByName(ctx.tenantId, year.id, data.name);
  if (clash) throw new ConflictError(`A class named "${data.name}" already exists for academic year ${year.code}`);

  const classGroup = await db.createClassGroup({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId,
    academicYearId: year.id, educationLevelId: data.educationLevelId, campusId: null,
    name: data.name, stream: data.stream ?? null, capacity: data.capacity ?? null,
    classTeacherStaffId: null,
  });
  await db.writeAudit(auditSnapshot(ctx, "school.class_created", "ClassGroup", classGroup.id, toClassPublic(classGroup)));
  return toClassPublic(classGroup);
}

// ── Learning areas ───────────────────────────────────────────────────────────

export async function createLearningArea(ctx: TenantContext, db: SchoolStructureDb,
  input: LearningAreaInput): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.learningareas.manage");

  const validation = validateLearningAreaInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  if (data.educationLevelId) {
    const level = await db.findEducationLevel(ctx.tenantId, data.educationLevelId);
    if (!level) throw new NotFoundError("Education level");
  }

  // Schema @@unique([tenantId, schoolId, code]).
  const clash = await db.findLearningAreaByCode(ctx.tenantId, data.code);
  if (clash) throw new ConflictError(`Learning area code ${data.code} is already in use in this school`);

  const area = await db.createLearningArea({
    tenantId: ctx.tenantId, schoolId: ctx.schoolId,
    code: data.code, name: data.name, educationLevelId: data.educationLevelId ?? null,
    isCore: data.isCore, isActive: true,
  });
  await db.writeAudit(auditSnapshot(ctx, "school.learning_area_created", "LearningArea", area.id, toAreaPublic(area)));
  return toAreaPublic(area);
}

// ── Timetable ────────────────────────────────────────────────────────────────

function overlapError(scope: "class" | "staff", clash: TimetableSlotRow): ConflictError {
  const who = scope === "class" ? "This class already has a lesson" : "This teacher is already booked";
  return new ConflictError(`${who} on day ${clash.dayOfWeek} between ${clash.startTime} and ${clash.endTime}`);
}

/**
 * Create or replace one weekly timetable slot with conflict detection:
 *  - the same class must not have another overlapping slot (same dayOfWeek,
 *    same term, startA < endB && startB < endA - half-open, so 08:00-09:00 and
 *    09:00-10:00 touch but never overlap);
 *  - the assigned teacher must not be double-booked the same way. The slot
 *    being replaced (input.slotId) is excluded from both scans.
 */
export async function upsertTimetableSlot(ctx: TenantContext, db: SchoolStructureDb,
  input: TimetableSlotInput): Promise<Record<string, unknown>> {
  requirePermission(ctx, "school.timetable.manage");

  const validation = validateTimetableSlotInput(input);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const term = await db.findTermById(data.termId);
  if (!term) throw new NotFoundError("Academic term");
  assertSameTenant(ctx, term.tenantId);

  const classGroup = await db.findClassGroupById(data.classGroupId);
  if (!classGroup) throw new NotFoundError("Class");
  assertSameTenant(ctx, classGroup.tenantId);

  const area = await db.findLearningAreaById(data.learningAreaId);
  if (!area) throw new NotFoundError("Learning area");
  assertSameTenant(ctx, area.tenantId);

  if (data.staffId) {
    const staff = await db.findStaff(ctx.tenantId, data.staffId);
    if (!staff) throw new NotFoundError("Staff");
  }

  // Replace path: the existing slot must exist and belong to this tenant.
  const existing = data.slotId ? await db.findTimetableSlotById(data.slotId) : null;
  if (data.slotId && !existing) throw new NotFoundError("Timetable slot");
  if (existing) assertSameTenant(ctx, existing.tenantId);
  const excludeSlotId = existing?.id;

  const classClashes = await db.findOverlappingSlots({
    tenantId: ctx.tenantId, termId: term.id, dayOfWeek: data.dayOfWeek,
    startTime: data.startTime, endTime: data.endTime, classGroupId: classGroup.id, excludeSlotId,
  });
  if (classClashes.length > 0) throw overlapError("class", classClashes[0]!);

  if (data.staffId) {
    const staffClashes = await db.findOverlappingSlots({
      tenantId: ctx.tenantId, termId: term.id, dayOfWeek: data.dayOfWeek,
      startTime: data.startTime, endTime: data.endTime, staffId: data.staffId, excludeSlotId,
    });
    if (staffClashes.length > 0) throw overlapError("staff", staffClashes[0]!);
  }

  const fields = {
    termId: term.id, classGroupId: classGroup.id, learningAreaId: area.id,
    staffId: data.staffId ?? null, dayOfWeek: data.dayOfWeek,
    startTime: data.startTime, endTime: data.endTime, classroom: data.classroom ?? null,
  };

  let slot: TimetableSlotRow;
  let action: string;
  if (existing) {
    slot = await db.updateTimetableSlot(existing.id, fields);
    action = "school.timetable_slot_updated";
  } else {
    slot = await db.createTimetableSlot({ tenantId: ctx.tenantId, schoolId: ctx.schoolId, ...fields });
    action = "school.timetable_slot_created";
  }
  await db.writeAudit(auditSnapshot(ctx, action, "TimetableSlot", slot.id, toSlotPublic(slot)));
  return toSlotPublic(slot);
}

/** Tenant-scoped weekly grid (rule: every list query spreads scopedTenantWhere). */
export async function listTimetable(ctx: TenantContext, db: SchoolStructureDb,
  filter: { termId?: string; classGroupId?: string }): Promise<Record<string, unknown>[]> {
  requirePermission(ctx, "school.settings.view");

  const rows = await db.listTimetableSlots({
    ...scopedTenantWhere(ctx),
    termId: filter.termId?.trim() || undefined,
    classGroupId: filter.classGroupId?.trim() || undefined,
  });

  // Weekly grid order: Monday first, then chronological within the day.
  // "HH:mm" strings sort lexicographically.
  return rows.slice()
    .sort((a, b) => a.dayOfWeek - b.dayOfWeek || (a.startTime < b.startTime ? -1 : a.startTime > b.startTime ? 1 : 0))
    .map(toSlotPublic);
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeSchoolStructureService(ctxProvider: () => TenantContext, db: SchoolStructureDb) {
  return {
    createYear: (input: AcademicYearInput) => createAcademicYear(ctxProvider(), db, input),
    setCurrentYear: (yearId: string) => setCurrentAcademicYear(ctxProvider(), db, yearId),
    createTerm: (input: TermInput) => createTerm(ctxProvider(), db, input),
    setCurrentTerm: (termId: string) => setCurrentTerm(ctxProvider(), db, termId),
    createEducationLevel: (input: EducationLevelInput) => createEducationLevel(ctxProvider(), db, input),
    createClass: (input: ClassInput) => createClass(ctxProvider(), db, input),
    createLearningArea: (input: LearningAreaInput) => createLearningArea(ctxProvider(), db, input),
    upsertTimetableSlot: (input: TimetableSlotInput) => upsertTimetableSlot(ctxProvider(), db, input),
    listTimetable: (filter: Parameters<typeof listTimetable>[2]) => listTimetable(ctxProvider(), db, filter),
  };
}
