/**
 * SchoolManSys - fees service (Document 10, Document 22 §11.9).
 *
 * Fee categories, per-class/per-term fee structures with line items, learner
 * fee assignments, and the charge-computation engine the billing module builds
 * Invoices from (computeLearnerTermCharges). Tenancy contract per function:
 * permission guard → validate → tenant-scoped query / assertSameTenant → audit.
 * Amounts are plain numbers here (≤ 2 decimal places, folded through round2()
 * after every addition - no float drift); the Prisma adapter maps them to
 * Decimal(14,2). Row shapes mirror prisma/schema.prisma models 1:1.
 */
import {
  ConflictError,
  NotFoundError,
  ValidationError,
} from "../../lib/tenancy/errors.ts";
import {
  assertSameTenant,
  requirePermission,
  scopedTenantWhere,
} from "../../lib/tenancy/guard.ts";
import type { TenantContext } from "../../lib/tenancy/tenant-context.ts";

import {
  round2,
  validateFeeAssignmentInput,
  validateFeeCategoryInput,
  validateFeeStructureInput,
  validateFeeStructureItemInput,
  type FeeAssignmentInput,
  type FeeCategoryInput,
  type FeeStructureInput,
  type FeeStructureItemInput,
} from "./validators.ts";

// ── Row shapes (mirror the Prisma models) ────────────────────────────────────

export interface FeeCategoryRow {
  id: string;
  tenantId: string;
  schoolId: string;
  code: string;
  name: string;
  description?: string | null;
  isActive: boolean;
}

export interface FeeStructureRow {
  id: string; tenantId: string; schoolId: string; name: string;
  academicYearId: string; termId: string;
  educationLevelId?: string | null; classGroupId?: string | null;
  boardingType: "DAY" | "BOARDING" | "BOTH";
  totalAmount: number; // Decimal(14,2) in Prisma - plain number here
  isActive: boolean;
}

export interface FeeStructureItemRow {
  id: string; tenantId: string; feeStructureId: string; feeCategoryId?: string | null;
  name: string;
  amount: number; // Decimal(14,2) in Prisma - plain number here
  isMandatory: boolean;
}

export interface LearnerFeeAssignmentRow {
  id: string; tenantId: string; schoolId: string; learnerId: string; feeStructureId: string;
  termId: string;
  customAmountOverride?: number | null; // Decimal(14,2)? in Prisma - plain number here
  startDate?: string | null; // ISO date validity window (schema-gap closure)
  endDate?: string | null;
  status: "ACTIVE" | "CANCELLED";
  /** "<tenantId>:<learnerId>:<feeStructureId>" while ACTIVE, null once CANCELLED. */
  activeKey?: string | null;
  assignedAt: Date;
}

export interface AuditEntry {
  tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string;
  beforeData?: unknown; afterData?: unknown; ipAddress?: string; userAgent?: string;
}

// ── Database port (implement with PrismaClient in the app) ───────────────────

export interface AcademicTermRef {
  id: string;
  tenantId: string;
  academicYearId: string;
  name: string;
}

export interface ClassGroupRef {
  id: string;
  tenantId: string;
  academicYearId: string;
  educationLevelId?: string | null;
  name: string;
}

export interface FeesDb {
  findTerm(tenantId: string, termId: string): Promise<AcademicTermRef | null>;
  findClassGroup(tenantId: string, classGroupId: string): Promise<ClassGroupRef | null>;
  findLearnerById(id: string): Promise<{ id: string; tenantId: string; status: string } | null>;
  findFeeCategoryByCode(tenantId: string, code: string): Promise<FeeCategoryRow | null>;
  findFeeCategoryById(tenantId: string, id: string): Promise<FeeCategoryRow | null>;
  /** Structure builder category select: active categories of the school. */
  listFeeCategories(tenantId: string): Promise<FeeCategoryRow[]>;
  findStructureByName(tenantId: string, termId: string, classGroupId: string, name: string): Promise<FeeStructureRow | null>;
  findStructureById(id: string): Promise<FeeStructureRow | null>;
  listItemsForStructure(tenantId: string, feeStructureId: string): Promise<FeeStructureItemRow[]>;
  listAssignmentsForLearner(tenantId: string, learnerId: string, status?: "ACTIVE" | "CANCELLED"): Promise<LearnerFeeAssignmentRow[]>;
  listStructures(where: {
    tenantId: string; termId?: string; classGroupId?: string; academicYearId?: string; isActive?: boolean; skip: number; take: number;
  }): Promise<{ rows: FeeStructureRow[]; total: number }>;
  listAssignments(where: {
    tenantId: string; learnerId?: string; feeStructureId?: string; termId?: string; status?: "ACTIVE" | "CANCELLED"; skip: number; take: number;
  }): Promise<{ rows: LearnerFeeAssignmentRow[]; total: number }>;
  createFeeCategory(data: Omit<FeeCategoryRow, "id">): Promise<FeeCategoryRow>;
  createFeeStructure(data: Omit<FeeStructureRow, "id">): Promise<FeeStructureRow>;
  createStructureItem(data: Omit<FeeStructureItemRow, "id">): Promise<FeeStructureItemRow>;
  updateStructureTotal(feeStructureId: string, totalAmount: number): Promise<void>;
  createFeeAssignment(data: Omit<LearnerFeeAssignmentRow, "id" | "assignedAt">): Promise<LearnerFeeAssignmentRow>;
  findAssignmentById(id: string): Promise<LearnerFeeAssignmentRow | null>;
  updateAssignmentStatus(id: string, status: "ACTIVE" | "CANCELLED", activeKey: string | null): Promise<void>;
  writeAudit(entry: AuditEntry): Promise<void>;
}

// ── Public snapshots ─────────────────────────────────────────────────────────

function toCategoryPublic(row: FeeCategoryRow): Record<string, unknown> {
  return { id: row.id, code: row.code, name: row.name, description: row.description ?? null, isActive: row.isActive };
}

function toStructurePublic(row: FeeStructureRow): Record<string, unknown> {
  return {
    id: row.id, name: row.name, academicYearId: row.academicYearId, termId: row.termId,
    educationLevelId: row.educationLevelId ?? null, classGroupId: row.classGroupId ?? null,
    boardingType: row.boardingType, totalAmount: row.totalAmount, isActive: row.isActive,
  };
}

function toItemPublic(row: FeeStructureItemRow): Record<string, unknown> {
  return {
    id: row.id, feeStructureId: row.feeStructureId, feeCategoryId: row.feeCategoryId ?? null,
    name: row.name, amount: row.amount, isMandatory: row.isMandatory,
  };
}

function toAssignmentPublic(row: LearnerFeeAssignmentRow): Record<string, unknown> {
  return {
    id: row.id, learnerId: row.learnerId, feeStructureId: row.feeStructureId, termId: row.termId,
    customAmountOverride: row.customAmountOverride ?? null, status: row.status,
    assignedAt: row.assignedAt.toISOString(),
  };
}

// ── Fee categories ───────────────────────────────────────────────────────────

export async function createFeeCategory(
  ctx: TenantContext,
  db: FeesDb,
  raw: FeeCategoryInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.fees.manage");

  const validation = validateFeeCategoryInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  // Schema @@unique([tenantId, schoolId, code]) mirrored as a pre-check.
  const clash = await db.findFeeCategoryByCode(ctx.tenantId, data.code);
  if (clash) {
    throw new ConflictError(`Fee category code ${data.code} is already in use in this school`);
  }

  const category = await db.createFeeCategory({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    code: data.code,
    name: data.name,
    description: data.description ?? null,
    isActive: true,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId, actorUserId: ctx.userId,
    action: "finance.fee_category_created",
    entityType: "FeeCategory",
    entityId: category.id,
    afterData: toCategoryPublic(category),
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
  });
  return toCategoryPublic(category);
}

// ── Fee structures ───────────────────────────────────────────────────────────

export async function createFeeStructure(
  ctx: TenantContext,
  db: FeesDb,
  raw: FeeStructureInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.fees.manage");

  const validation = validateFeeStructureInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const term = await db.findTerm(ctx.tenantId, data.termId);
  if (!term) throw new NotFoundError("Term");
  const classGroup = await db.findClassGroup(ctx.tenantId, data.classGroupId);
  if (!classGroup) throw new NotFoundError("Class");

  // Business rule: one structure name per class + term (schema gap: the Prisma
  // model has no @@unique - enforced here and by the adapter write backstop).
  const clash = await db.findStructureByName(ctx.tenantId, data.termId, data.classGroupId, data.name);
  if (clash) {
    throw new ConflictError(`A fee structure named ${data.name} already exists for this class and term`);
  }

  const structure = await db.createFeeStructure({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    name: data.name,
    academicYearId: term.academicYearId,
    termId: term.id,
    educationLevelId: classGroup.educationLevelId ?? null,
    classGroupId: classGroup.id,
    boardingType: "BOTH",
    totalAmount: 0, // recomputed on every item added below
    isActive: true,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId, actorUserId: ctx.userId,
    action: "finance.fee_structure_created",
    entityType: "FeeStructure",
    entityId: structure.id,
    afterData: { ...toStructurePublic(structure), campusId: data.campusId ?? null, notes: data.notes ?? null },
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
  });
  return toStructurePublic(structure);
}

export async function addStructureItem(
  ctx: TenantContext,
  db: FeesDb,
  feeStructureId: string,
  raw: FeeStructureItemInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.fees.manage");

  const validation = validateFeeStructureItemInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const structure = await db.findStructureById(feeStructureId);
  if (!structure) throw new NotFoundError("Fee structure");
  assertSameTenant(ctx, structure.tenantId);

  if (data.feeCategoryId) {
    const category = await db.findFeeCategoryById(ctx.tenantId, data.feeCategoryId);
    if (!category) throw new NotFoundError("Fee category");
  }

  const item = await db.createStructureItem({
    tenantId: ctx.tenantId,
    feeStructureId: structure.id,
    feeCategoryId: data.feeCategoryId ?? null,
    name: data.name,
    amount: data.amount,
    isMandatory: data.isMandatory ?? true,
  });

  const items = await db.listItemsForStructure(ctx.tenantId, structure.id);
  let total = 0;
  for (const row of items) total = round2(total + row.amount);
  await db.updateStructureTotal(structure.id, total);

  await db.writeAudit({
    tenantId: ctx.tenantId, actorUserId: ctx.userId,
    action: "finance.fee_structure_item_added",
    entityType: "FeeStructureItem",
    entityId: item.id,
    afterData: { ...toItemPublic(item), structureName: structure.name, structureTotal: total, sortOrder: data.sortOrder ?? null },
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
  });
  return { ...toItemPublic(item), structureTotalAmount: total };
}

// ── Learner fee assignments ──────────────────────────────────────────────────

export async function assignFeeToLearner(
  ctx: TenantContext,
  db: FeesDb,
  raw: FeeAssignmentInput,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.fees.manage");

  const validation = validateFeeAssignmentInput(raw);
  if (!validation.ok) throw new ValidationError(validation.errors);
  const data = validation.value;

  const learner = await db.findLearnerById(data.learnerId);
  if (!learner) throw new NotFoundError("Learner");
  assertSameTenant(ctx, learner.tenantId);

  const structure = await db.findStructureById(data.feeStructureId);
  if (!structure) throw new NotFoundError("Fee structure");
  assertSameTenant(ctx, structure.tenantId);

  const active = await db.listAssignmentsForLearner(ctx.tenantId, data.learnerId, "ACTIVE");
  if (active.some((a) => a.feeStructureId === structure.id)) {
    throw new ConflictError("The learner already has an active fee assignment for this structure");
  }

  const assignment = await db.createFeeAssignment({
    tenantId: ctx.tenantId,
    schoolId: ctx.schoolId,
    learnerId: data.learnerId,
    feeStructureId: structure.id,
    termId: structure.termId,
    customAmountOverride: data.overrideAmount ?? null,
    startDate: data.startDate ?? null,
    endDate: data.endDate ?? null,
    status: "ACTIVE",
    // Active-only unique backstop (schema-gap closure): the DB unique on
    // activeKey fires only while the row is ACTIVE; cancelling nulls it.
    activeKey: `${ctx.tenantId}:${data.learnerId}:${structure.id}`,
  });

  await db.writeAudit({
    tenantId: ctx.tenantId, actorUserId: ctx.userId,
    action: "finance.fee_assignment_created",
    entityType: "LearnerFeeAssignment",
    entityId: assignment.id,
    afterData: {
      ...toAssignmentPublic(assignment),
      validityStart: data.startDate,
      validityEnd: data.endDate ?? null,
    },
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
  });
  return toAssignmentPublic(assignment);
}

/**
 * Cancel an ACTIVE fee assignment (schema-gap closure companion): frees the
 * learner for re-assignment by nulling activeKey, so the DB-level unique only
 * ever spans ACTIVE rows. Unknown id → NOT_FOUND; another tenant's →
 * CROSS_TENANT_BLOCKED; cancelling an already-CANCELLED row → CONFLICT.
 */
export async function cancelFeeAssignment(
  ctx: TenantContext,
  db: FeesDb,
  assignmentId: string,
): Promise<Record<string, unknown>> {
  requirePermission(ctx, "finance.fees.manage");
  const id = assignmentId?.trim();
  if (!id) {
    throw new ValidationError([{ field: "assignmentId", message: "Assignment id is required" }]);
  }

  const assignment = await db.findAssignmentById(id);
  if (!assignment) throw new NotFoundError("Fee assignment");
  assertSameTenant(ctx, assignment.tenantId);
  if (assignment.status !== "ACTIVE") {
    throw new ConflictError("Fee assignment is already cancelled");
  }

  await db.updateAssignmentStatus(id, "CANCELLED", null);

  await db.writeAudit({
    tenantId: ctx.tenantId, actorUserId: ctx.userId,
    action: "finance.fee_assignment_cancelled",
    entityType: "LearnerFeeAssignment",
    entityId: id,
    beforeData: toAssignmentPublic(assignment),
    afterData: { status: "CANCELLED", activeKey: null },
    ipAddress: ctx.ipAddress, userAgent: ctx.userAgent,
  });
  return {
    id,
    learnerId: assignment.learnerId,
    feeStructureId: assignment.feeStructureId,
    status: "CANCELLED",
  };
}

// ── Tenant-scoped listings ───────────────────────────────────────────────────

export async function listStructures(
  ctx: TenantContext,
  db: FeesDb,
  filter: { termId?: string; classGroupId?: string; academicYearId?: string; isActive?: boolean; page?: number; pageSize?: number },
): Promise<{ rows: Record<string, unknown>[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "finance.fees.manage");
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const result = await db.listStructures({
    ...scopedTenantWhere(ctx),
    termId: filter.termId,
    classGroupId: filter.classGroupId,
    academicYearId: filter.academicYearId,
    isActive: filter.isActive,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows.map(toStructurePublic), total: result.total, page, pageSize };
}

export async function listAssignments(
  ctx: TenantContext,
  db: FeesDb,
  filter: { learnerId?: string; feeStructureId?: string; termId?: string; status?: string; page?: number; pageSize?: number },
): Promise<{ rows: Record<string, unknown>[]; total: number; page: number; pageSize: number }> {
  requirePermission(ctx, "finance.fees.manage");
  const page = Math.max(1, filter.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, filter.pageSize ?? 20));
  const status = filter.status === "ACTIVE" || filter.status === "CANCELLED" ? filter.status : undefined;
  const result = await db.listAssignments({
    ...scopedTenantWhere(ctx),
    learnerId: filter.learnerId,
    feeStructureId: filter.feeStructureId,
    termId: filter.termId,
    status,
    skip: (page - 1) * pageSize,
    take: pageSize,
  });
  return { rows: result.rows.map(toAssignmentPublic), total: result.total, page, pageSize };
}

// ── Charge computation (billing adapter's source of truth) ───────────────────

export interface ChargeLine {
  description: string;
  amount: number;
}

export interface LearnerTermCharges {
  learnerId: string;
  termId: string;
  currency: "KES";
  lines: ChargeLine[];
  total: number;
}

/**
 * Every charge line an Invoice for this learner + term must carry, and the
 * exact total (round2-stable). The learner's ACTIVE fee assignments whose
 * structure's term matches contribute their items as lines, or a single
 * structure-named line when the assignment carries customAmountOverride. The
 * billing adapter turns this into Invoice + InvoiceItem rows (CONTRACT.md §7).
 */
export async function computeLearnerTermCharges(
  ctx: TenantContext,
  db: FeesDb,
  input: { learnerId: string; termId: string },
): Promise<LearnerTermCharges> {
  requirePermission(ctx, "finance.fees.manage");

  const learnerId = input.learnerId?.trim();
  const termId = input.termId?.trim();
  const fieldErrors = [
    ...(learnerId ? [] : [{ field: "learnerId", message: "Learner id is required" }]),
    ...(termId ? [] : [{ field: "termId", message: "Term id is required" }]),
  ];
  if (fieldErrors.length > 0) throw new ValidationError(fieldErrors);

  const learner = await db.findLearnerById(learnerId);
  if (!learner) throw new NotFoundError("Learner");
  assertSameTenant(ctx, learner.tenantId);

  const term = await db.findTerm(ctx.tenantId, termId);
  if (!term) throw new NotFoundError("Term");

  const assignments = await db.listAssignmentsForLearner(ctx.tenantId, learnerId, "ACTIVE");
  const lines: ChargeLine[] = [];
  let total = 0;
  for (const assignment of assignments) {
    const structure = await db.findStructureById(assignment.feeStructureId);
    if (!structure) throw new NotFoundError("Fee structure");
    assertSameTenant(ctx, structure.tenantId);
    if (structure.termId !== termId) continue;

    if (assignment.customAmountOverride != null) {
      const amount = round2(assignment.customAmountOverride);
      lines.push({ description: structure.name, amount });
      total = round2(total + amount);
      continue;
    }
    const items = await db.listItemsForStructure(ctx.tenantId, structure.id);
    for (const item of items) {
      const amount = round2(item.amount);
      lines.push({ description: item.name, amount });
      total = round2(total + amount);
    }
  }
  return { learnerId, termId, currency: "KES", lines, total };
}

/** Convenience wrapper so handlers can bind ctx + db once. */
export function makeFeesService(ctxProvider: () => TenantContext, db: FeesDb) {
  return {
    createCategory: (input: FeeCategoryInput) => createFeeCategory(ctxProvider(), db, input),
    createStructure: (input: FeeStructureInput) => createFeeStructure(ctxProvider(), db, input),
    addStructureItem: (structureId: string, input: FeeStructureItemInput) => addStructureItem(ctxProvider(), db, structureId, input),
    assignToLearner: (input: FeeAssignmentInput) => assignFeeToLearner(ctxProvider(), db, input),
    cancelAssignment: (assignmentId: string) => cancelFeeAssignment(ctxProvider(), db, assignmentId),
    listStructures: (filter: Parameters<typeof listStructures>[2]) => listStructures(ctxProvider(), db, filter),
    listAssignments: (filter: Parameters<typeof listAssignments>[2]) => listAssignments(ctxProvider(), db, filter),
    computeTermCharges: (learnerId: string, termId: string) => computeLearnerTermCharges(ctxProvider(), db, { learnerId, termId }),
  };
}
