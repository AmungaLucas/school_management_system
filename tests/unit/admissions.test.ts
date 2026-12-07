/**
 * SchoolManSys - admissions service unit tests with ONE in-memory db mock
 * implementing BOTH AdmissionsDbPort and learners' LearnersDb (conversion
 * calls the real learners service, so adapters must satisfy both ports with
 * a single object - the mock doubles as the adapter contract).
 *
 * Run in the app repository:
 *   npx tsx --test tests/unit/admissions.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ConflictError,
  CrossTenantAccessError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from "../../src/lib/tenancy/errors.ts";
import type { TenantContext } from "../../src/lib/tenancy/tenant-context.ts";
import {
  convertApplication,
  createApplication,
  createEnquiry,
  decideApplication,
  listApplicationDecisions,
  listApplications,
  listEnquiries,
  progressEnquiry,
  type AdmissionsDbPort,
  type AdmissionApplicationRow,
  type AdmissionDecisionRow,
  type AdmissionEnquiryRow,
} from "../../src/modules/admissions/service.ts";
import {
  normalizeKenyanPhone,
  validateCreateApplicationInput,
  validateCreateEnquiryInput,
} from "../../src/modules/admissions/validators.ts";

// ── In-memory combined db (AdmissionsDbPort + LearnersDb) ────────────────────

interface Store {
  classGroups: Map<string, { id: string; academicYearId: string; name: string; tenantId: string }>;
  learners: Array<{ id: string; tenantId: string; schoolId: string; admissionNumber: string; firstName: string; middleName?: string | null; lastName: string; dateOfBirth?: Date | null; gender?: string | null; status: string; admissionDate?: Date | null; createdAt: Date }>;
  enrolments: Array<{ id: string; tenantId: string; schoolId: string; learnerId: string; classGroupId: string; academicYearId: string; status: string; enrolmentDate: Date }>;
  guardians: Array<{ id: string; tenantId: string; schoolId: string; firstName: string; lastName: string; phoneNumber?: string | null }>;
  guardianLinks: Array<{ tenantId: string; schoolId: string; learnerId: string; guardianId: string; relationship: string; isPrimaryContact: boolean; accessLevel: string }>;
  identifiers: Array<{ tenantId: string; learnerId: string; type: string; identifierValue: string; issuedBy?: string }>;
  enquiries: AdmissionEnquiryRow[];
  applications: AdmissionApplicationRow[];
  decisions: AdmissionDecisionRow[];
  audit: Array<{ tenantId: string; actorUserId: string; action: string; entityType: string; entityId?: string; beforeData?: unknown; afterData?: unknown }>;
}

function makeStore(): Store {
  return {
    classGroups: new Map([
      ["cls_1", { id: "cls_1", academicYearId: "ayr_2026", name: "Grade 4 - Blue", tenantId: "tnt_demo" }],
      ["cls_9", { id: "cls_9", academicYearId: "ayr_2026", name: "Grade 9 - Rival", tenantId: "tnt_rival" }],
    ]),
    learners: [], enrolments: [], guardians: [], guardianLinks: [], identifiers: [],
    enquiries: [], applications: [], decisions: [], audit: [],
  };
}

let seq = 0;
function makeDb(store: Store): AdmissionsDbPort {
  const nextId = (prefix: string) => `${prefix}_${String(++seq).padStart(4, "0")}`;
  return {
    // ── LearnersDb (exercised by registerLearner during conversion) ──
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
      const matched = store.learners.filter((l) => l.tenantId === where.tenantId);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createLearner(data) {
      if (store.learners.some((l) => l.tenantId === data.tenantId && l.admissionNumber === data.admissionNumber)) {
        throw new Error("UNIQUE_VIOLATION: learners.tenantId_admissionNumber");
      }
      const learner = { ...data, id: nextId("lrn"), createdAt: new Date() } as (typeof store.learners)[number];
      store.learners.push(learner);
      return learner;
    },
    async updateLearnerStatus(id, status) {
      const learner = store.learners.find((l) => l.id === id);
      if (learner) learner.status = status;
    },
    async createEnrolment(data) {
      const enrolment = { ...data, id: nextId("id") } as (typeof store.enrolments)[number];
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
      const guardian = { ...data, id: nextId("id") } as (typeof store.guardians)[number];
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

    // ── AdmissionsDbPort ──
    async createEnquiry(data) {
      const row: AdmissionEnquiryRow = { ...data, id: nextId("enq"), createdAt: new Date(), updatedAt: new Date() };
      store.enquiries.push(row);
      return row;
    },
    async findEnquiryById(id) {
      return store.enquiries.find((e) => e.id === id) ?? null;
    },
    async updateEnquiryStatus(id, status) {
      const enquiry = store.enquiries.find((e) => e.id === id);
      if (enquiry) {
        enquiry.status = status;
        enquiry.updatedAt = new Date();
      }
    },
    async listEnquiries(where) {
      const matched = store.enquiries
        .filter((e) => e.tenantId === where.tenantId)
        .filter((e) => !where.status || e.status === where.status);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async countApplications(tenantId) {
      return store.applications.filter((a) => a.tenantId === tenantId).length;
    },
    async findApplicationByNumber(tenantId, applicationNumber) {
      return store.applications.find((a) => a.tenantId === tenantId && a.applicationNumber === applicationNumber) ?? null;
    },
    async findApplicationById(id) {
      return store.applications.find((a) => a.id === id) ?? null;
    },
    async findApplicationByEnquiry(tenantId, enquiryId) {
      return store.applications.find((a) => a.tenantId === tenantId && a.enquiryId === enquiryId) ?? null;
    },
    async createApplication(data) {
      const row: AdmissionApplicationRow = { ...data, id: nextId("app"), appliedAt: new Date() };
      store.applications.push(row);
      return row;
    },
    async updateApplicationStatus(id, data) {
      const application = store.applications.find((a) => a.id === id);
      if (application) {
        application.status = data.status;
        application.decidedAt = data.decidedAt;
        application.decisionNotes = data.decisionNotes;
      }
    },
    async updateApplicationConversion(id, convertedLearnerId) {
      const application = store.applications.find((a) => a.id === id);
      if (application) {
        application.convertedLearnerId = convertedLearnerId;
        application.status = "CONVERTED";
      }
    },
    async listApplications(where) {
      const matched = store.applications
        .filter((a) => a.tenantId === where.tenantId)
        .filter((a) => !where.status || a.status === where.status);
      return { rows: matched.slice(where.skip, where.skip + where.take), total: matched.length };
    },
    async createDecision(data) {
      const row: AdmissionDecisionRow = { ...data, id: nextId("dec") };
      store.decisions.push(row);
      return row;
    },
    async listDecisionsForApplication(tenantId, applicationId) {
      return store.decisions.filter((d) => d.tenantId === tenantId && d.applicationId === applicationId);
    },
  };
}

// ── Context and fixtures ─────────────────────────────────────────────────────

const FULL_PERMISSIONS = [
  "admissions.enquiries.view", "admissions.enquiries.manage",
  "admissions.applications.view", "admissions.applications.create",
  "admissions.applications.decide", "admissions.applications.convert",
  "learners.view", "learners.create",
];

function buildContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return {
    userId: "usr_admin",
    tenantId: "tnt_demo",
    schoolId: "sch_demo",
    membershipId: "mem_1",
    membershipStatus: "ACTIVE",
    roleCodes: ["SCHOOL_ADMIN"],
    permissions: new Set(FULL_PERMISSIONS),
    ipAddress: "10.0.0.1",
    userAgent: "node-test",
    ...overrides,
  };
}

const baseEnquiry = {
  enquirerName: "Grace Otieno",
  phoneNumber: "0712 345 678",
  email: "grace.otieno@example.com",
  learnerName: "Amina Otieno",
  source: "WALK_IN" as const,
  notes: "Visited the office on open day",
  nextFollowUpAt: "2026-02-01",
};

const baseApplication = {
  firstName: "Amina", middleName: "Wanjiku", lastName: "Otieno",
  dateOfBirth: "2016-03-14", gender: "FEMALE" as const,
  educationLevelId: "lvl_primary", academicYearId: "ayr_2026",
  targetClassGroupId: "cls_1",
  guardianName: "Grace Otieno", guardianPhone: "0712 345 678",
};

/** Drive one application RECEIVED → UNDER_REVIEW → INTERVIEW_SCHEDULED → ACCEPTED. */
async function createAcceptedApplication(ctx: TenantContext, db: AdmissionsDbPort, overrides = {}) {
  const application = await createApplication(ctx, db, { ...baseApplication, ...overrides });
  const applicationId = String(application.id);
  await decideApplication(ctx, db, applicationId, { decision: "UNDER_REVIEW", notes: "Documents complete" });
  await decideApplication(ctx, db, applicationId, { decision: "INTERVIEW_SCHEDULED", decidedAt: "2026-02-20" });
  await decideApplication(ctx, db, applicationId, { decision: "ACCEPTED", decidedAt: "2026-03-02", notes: "Passed interview" });
  return application;
}

// ── Validator checks ─────────────────────────────────────────────────────────

test("enquiry validator normalizes the phone, defaults source to OTHER and rejects bad input", () => {
  // Kenyan-phone helper rules shared with the learners module.
  assert.equal(normalizeKenyanPhone("0712 345 678"), "+254712345678");
  assert.equal(normalizeKenyanPhone("0110 000 111"), "+254110000111");
  assert.equal(normalizeKenyanPhone("+254722000111"), "+254722000111");
  assert.equal(normalizeKenyanPhone("+447700900123"), null);

  const good = validateCreateEnquiryInput(baseEnquiry);
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.phoneNumber, "+254712345678");
    assert.equal(good.value.source, "WALK_IN");
    assert.equal(good.value.nextFollowUpAt?.getUTCFullYear(), 2026);
  }

  const defaulted = validateCreateEnquiryInput({ enquirerName: "John  Mwangi", phoneNumber: "+254110000111" });
  assert.equal(defaulted.ok, true);
  if (defaulted.ok) {
    assert.equal(defaulted.value.source, "OTHER");
    assert.equal(defaulted.value.phoneNumber, "+254110000111");
  }

  const bad = validateCreateEnquiryInput({
    enquirerName: "x".repeat(130),
    phoneNumber: "12345",
    source: "EMAIL" as never,
    email: "not-an-email",
    nextFollowUpAt: "2026/02/01",
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    const fields = bad.errors.map((e) => e.field);
    for (const field of ["enquirerName", "phoneNumber", "source", "email", "nextFollowUpAt"]) {
      assert.ok(fields.includes(field), `expected error on ${field}`);
    }
  }
});

test("application validator enforces age 2-21, letters-only names, gender enum and Kenyan guardian phone", () => {
  const good = validateCreateApplicationInput(baseApplication);
  assert.equal(good.ok, true);
  if (good.ok) {
    assert.equal(good.value.guardianPhone, "+254712345678");
    assert.equal(good.value.dateOfBirth.getUTCFullYear(), 2016);
  }

  const bad = validateCreateApplicationInput({
    ...baseApplication,
    firstName: "Amina123",
    lastName: "",
    dateOfBirth: "2025-09-01",
    gender: "X" as never,
    guardianPhone: "077 12",
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    const fields = bad.errors.map((e) => e.field);
    for (const field of ["firstName", "lastName", "dateOfBirth", "gender", "guardianPhone"]) {
      assert.ok(fields.includes(field), `expected error on ${field}`);
    }
  }

  const tooOld = validateCreateApplicationInput({ ...baseApplication, dateOfBirth: "2000-01-01" });
  assert.equal(tooOld.ok, false);
});

// ── Happy path ───────────────────────────────────────────────────────────────

test("happy path: enquiry→application→decisions→convert creates learner ADM/2026/0001, sets convertedLearnerId, writes all audits", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const enquiry = await createEnquiry(ctx, db, baseEnquiry);
  const enquiryId = String(enquiry.id);
  assert.equal(enquiry.status, "NEW");
  await progressEnquiry(ctx, db, { enquiryId, status: "FOLLOW_UP" });

  const application = await createApplication(ctx, db, { ...baseApplication, enquiryId });
  assert.equal(application.status, "RECEIVED");
  assert.match(String(application.applicationNumber), /^APP\/\d{4}\/0001$/);
  // Creating the application marks the enquiry CONVERTED automatically.
  assert.equal(store.enquiries[0]?.status, "CONVERTED");

  await decideApplication(ctx, db, String(application.id), { decision: "UNDER_REVIEW", notes: "Documents complete" });
  await decideApplication(ctx, db, String(application.id), { decision: "INTERVIEW_SCHEDULED", decidedAt: "2026-02-20" });
  const accepted = await decideApplication(ctx, db, String(application.id), {
    decision: "ACCEPTED", decidedAt: "2026-03-02", notes: "Passed interview",
  });
  assert.equal(accepted.applicationStatus, "ACCEPTED");

  const history = await listApplicationDecisions(ctx, db, String(application.id));
  assert.equal(history.length, 3);
  assert.equal(history[2]?.decision, "ACCEPTED");

  const result = await convertApplication(ctx, db, String(application.id));
  assert.equal(result.status, "CONVERTED");
  assert.match(String(result.admissionNumber), /^ADM\/2026\/0001$/); // real registerLearner sequence
  const learnerId = String(result.learnerId);
  assert.ok(learnerId.length > 0);

  const appRow = store.applications[0];
  assert.equal(appRow.status, "CONVERTED");
  assert.equal(appRow.convertedLearnerId, learnerId);

  // The learner was registered by the REAL learners service.
  assert.equal(store.learners.length, 1);
  assert.equal(store.learners[0]?.id, learnerId);
  assert.equal(store.learners[0]?.admissionNumber, "ADM/2026/0001");
  assert.equal(store.learners[0]?.status, "ACTIVE");
  assert.equal(store.enrolments.length, 1);
  assert.equal(store.enrolments[0]?.classGroupId, "cls_1");
  assert.equal(store.enrolments[0]?.academicYearId, "ayr_2026");
  assert.equal(store.enrolments[0]?.status, "ACTIVE");

  // Decision history rows were appended, never overwritten.
  assert.equal(store.decisions.length, 3);
  assert.deepEqual(store.decisions.map((d) => d.decision), ["UNDER_REVIEW", "INTERVIEW_SCHEDULED", "ACCEPTED"]);

  const actions = store.audit.map((a) => a.action);
  for (const action of [
    "admission.enquiry_created", "admission.enquiry_progressed", "admission.application_created",
    "admission.decision_recorded", "learner.registered", "admission.application_converted",
  ]) {
    assert.ok(actions.includes(action), `expected audit ${action}`);
  }
  const progressed = store.audit.find((a) => a.action === "admission.enquiry_progressed");
  assert.equal((progressed?.beforeData as { status: string }).status, "NEW");
  assert.equal((progressed?.afterData as { status: string }).status, "FOLLOW_UP");
  const converted = store.audit.find((a) => a.action === "admission.application_converted");
  assert.equal((converted?.afterData as { learnerId: string }).learnerId, learnerId);
});

// ── Permission gating ────────────────────────────────────────────────────────

test("createEnquiry/progressEnquiry without admissions.enquiries.manage are blocked before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const viewer = buildContext({ permissions: new Set(["admissions.enquiries.view"]) });

  await assert.rejects(() => createEnquiry(viewer, db, baseEnquiry), ForbiddenError);
  assert.equal(store.enquiries.length, 0);
  assert.equal(store.audit.length, 0);

  const enquiry = await createEnquiry(buildContext(), db, baseEnquiry);
  await assert.rejects(
    () => progressEnquiry(viewer, db, { enquiryId: String(enquiry.id), status: "FOLLOW_UP" }),
    ForbiddenError,
  );
  assert.equal(store.enquiries[0]?.status, "NEW");
});

test("createApplication/decideApplication without their permissions are blocked before any write", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const noCreate = buildContext({
    permissions: new Set(FULL_PERMISSIONS.filter((p) => p !== "admissions.applications.create")),
  });
  await assert.rejects(() => createApplication(noCreate, db, baseApplication), ForbiddenError);
  assert.equal(store.applications.length, 0);
  assert.equal(store.audit.length, 0);

  const application = await createApplication(buildContext(), db, baseApplication);
  const auditsBefore = store.audit.length;
  const noDecide = buildContext({
    permissions: new Set(FULL_PERMISSIONS.filter((p) => p !== "admissions.applications.decide")),
  });
  await assert.rejects(
    () => decideApplication(noDecide, db, String(application.id), { decision: "UNDER_REVIEW" }),
    ForbiddenError,
  );
  assert.equal(store.applications[0]?.status, "RECEIVED");
  assert.equal(store.decisions.length, 0);
  assert.equal(store.audit.length, auditsBefore);
});

test("convertApplication needs BOTH admissions.applications.convert and learners.create - missing either writes nothing", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const application = await createAcceptedApplication(buildContext(), db);
  const auditsBefore = store.audit.length;

  // Variant A: admissions side code present, conversion code missing.
  const noConvert = buildContext({
    permissions: new Set(FULL_PERMISSIONS.filter((p) => p !== "admissions.applications.convert")),
  });
  await assert.rejects(() => convertApplication(noConvert, db, String(application.id)), ForbiddenError);

  // Variant B: the double-permission rule - convert granted, learners.create missing.
  const noLearners = buildContext({
    permissions: new Set(FULL_PERMISSIONS.filter((p) => p !== "learners.create")),
  });
  await assert.rejects(() => convertApplication(noLearners, db, String(application.id)), ForbiddenError);

  assert.equal(store.learners.length, 0);
  assert.equal(store.enrolments.length, 0);
  assert.equal(store.applications[0]?.status, "ACCEPTED");
  assert.equal(store.applications[0]?.convertedLearnerId ?? null, null);
  assert.equal(store.audit.length, auditsBefore); // not even an audit entry
});

// ── Tenancy ──────────────────────────────────────────────────────────────────

test("by-id access to another tenant's enquiry/application is blocked with CROSS_TENANT_BLOCKED", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const enquiry = await createEnquiry(buildContext(), db, baseEnquiry);
  const application = await createApplication(buildContext(), db, baseApplication);
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });

  await assert.rejects(
    () => decideApplication(rival, db, String(application.id), { decision: "UNDER_REVIEW" }),
    CrossTenantAccessError,
  );
  await assert.rejects(() => listApplicationDecisions(rival, db, String(application.id)), CrossTenantAccessError);
  await assert.rejects(
    () => progressEnquiry(rival, db, { enquiryId: String(enquiry.id), status: "FOLLOW_UP" }),
    CrossTenantAccessError,
  );
  await assert.rejects(() => convertApplication(rival, db, String(application.id)), CrossTenantAccessError);

  // A missing id stays a 404; only foreign ids get the 403 anti-IDOR signal.
  await assert.rejects(
    () => decideApplication(buildContext(), db, "app_missing", { decision: "UNDER_REVIEW" }),
    NotFoundError,
  );

  // The owner proceeds normally.
  const decision = await decideApplication(buildContext(), db, String(application.id), { decision: "UNDER_REVIEW" });
  assert.equal(decision.applicationStatus, "UNDER_REVIEW");
});

// ── Decision state machine ───────────────────────────────────────────────────

test("decideApplication rejects RECEIVED→ACCEPTED with a message naming from→to", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const application = await createApplication(buildContext(), db, baseApplication);

  await assert.rejects(
    () => decideApplication(buildContext(), db, String(application.id), { decision: "ACCEPTED" }),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /from RECEIVED to ACCEPTED/);
      return true;
    },
  );
  assert.equal(store.decisions.length, 0);
  assert.equal(store.applications[0]?.status, "RECEIVED");

  // The legal first step still works after the rejected jump.
  const decision = await decideApplication(buildContext(), db, String(application.id), { decision: "UNDER_REVIEW" });
  assert.equal(decision.applicationStatus, "UNDER_REVIEW");
});

test("WITHDRAWN works from a non-terminal state; terminal applications accept no further decisions", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();

  const withdrawn = await createApplication(ctx, db, baseApplication);
  const result = await decideApplication(ctx, db, String(withdrawn.id), { decision: "WITHDRAWN", notes: "Family relocated" });
  assert.equal(result.applicationStatus, "WITHDRAWN");
  await assert.rejects(
    () => decideApplication(ctx, db, String(withdrawn.id), { decision: "UNDER_REVIEW" }),
    ConflictError,
  );

  const accepted = await createAcceptedApplication(ctx, db);
  await assert.rejects(
    () => decideApplication(ctx, db, String(accepted.id), { decision: "WAITLISTED" }),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /already ACCEPTED/);
      return true;
    },
  );
});

// ── Conversion guards ────────────────────────────────────────────────────────

test("converting a REJECTED application conflicts and creates no learner", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const application = await createApplication(ctx, db, baseApplication);
  await decideApplication(ctx, db, String(application.id), { decision: "UNDER_REVIEW" });
  await decideApplication(ctx, db, String(application.id), { decision: "REJECTED" });

  await assert.rejects(
    () => convertApplication(ctx, db, String(application.id)),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /Only ACCEPTED applications can be converted/);
      return true;
    },
  );
  assert.equal(store.learners.length, 0);
  assert.equal(store.applications[0]?.status, "REJECTED");
});

test("converting twice conflicts with 'already converted' and creates exactly one learner", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const application = await createAcceptedApplication(ctx, db);

  const first = await convertApplication(ctx, db, String(application.id));
  assert.ok(String(first.learnerId).length > 0);

  await assert.rejects(
    () => convertApplication(ctx, db, String(application.id)),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /already been converted/);
      return true;
    },
  );
  assert.equal(store.learners.length, 1);
  assert.equal(store.applications[0]?.convertedLearnerId, String(first.learnerId));
});

// ── Validation surfaces on the service ───────────────────────────────────────

test("invalid guardian phone on createApplication fails 422 with fieldErrors and writes nothing", async () => {
  const store = makeStore();
  const db = makeDb(store);
  try {
    await createApplication(buildContext(), db, { ...baseApplication, guardianPhone: "077 12" });
    assert.fail("expected ValidationError");
  } catch (e) {
    assert.ok(e instanceof ValidationError);
    assert.equal(e.fieldErrors?.[0]?.field, "guardianPhone");
  }
  assert.equal(store.applications.length, 0);
  assert.equal(store.learners.length, 0);
  assert.equal(store.audit.filter((a) => a.action.startsWith("admission.")).length, 0);
});

test("application targeting a class group from another tenant is NOT_FOUND", async () => {
  const store = makeStore();
  const db = makeDb(store);
  await assert.rejects(
    () => createApplication(buildContext(), db, { ...baseApplication, targetClassGroupId: "cls_9" }),
    NotFoundError,
  );
  await assert.rejects(
    () => createApplication(buildContext(), db, { ...baseApplication, targetClassGroupId: "cls_missing" }),
    NotFoundError,
  );
  assert.equal(store.applications.length, 0);
  assert.equal(store.audit.length, 0);
});

// ── Enquiry lifecycle ────────────────────────────────────────────────────────

test("enquiry progress lifecycle: NEW→CONVERTED rejected, CONVERTED needs an application, CLOSED is terminal", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const enquiry = await createEnquiry(ctx, db, baseEnquiry);
  const enquiryId = String(enquiry.id);

  await assert.rejects(
    () => progressEnquiry(ctx, db, { enquiryId, status: "CONVERTED" }),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /from NEW to CONVERTED/);
      return true;
    },
  );
  await progressEnquiry(ctx, db, { enquiryId, status: "FOLLOW_UP" });
  await assert.rejects(
    () => progressEnquiry(ctx, db, { enquiryId, status: "CONVERTED" }),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /has not produced an application/);
      return true;
    },
  );
  await progressEnquiry(ctx, db, { enquiryId, status: "CLOSED" });
  await assert.rejects(
    () => progressEnquiry(ctx, db, { enquiryId, status: "FOLLOW_UP" }),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /from CLOSED to FOLLOW_UP/);
      return true;
    },
  );
  await assert.rejects(
    () => progressEnquiry(ctx, db, { enquiryId: "enq_missing", status: "FOLLOW_UP" }),
    NotFoundError,
  );
});

test("a second application for a converted enquiry conflicts; unlinked applications leave enquiries untouched", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const ctx = buildContext();
  const enquiry = await createEnquiry(ctx, db, baseEnquiry);
  const enquiryId = String(enquiry.id);

  const first = await createApplication(ctx, db, { ...baseApplication, enquiryId });
  assert.equal(first.enquiryId, enquiryId);
  assert.equal(store.enquiries[0]?.status, "CONVERTED");

  await assert.rejects(
    () => createApplication(ctx, db, { ...baseApplication, enquiryId }),
    (e: unknown) => {
      assert.ok(e instanceof ConflictError);
      assert.match(e.message, /already produced an application/);
      return true;
    },
  );
  assert.equal(store.applications.length, 1);

  await createApplication(ctx, db, baseApplication);
  assert.equal(store.applications.length, 2);
  assert.equal(store.enquiries[0]?.status, "CONVERTED"); // still just the link from the first
});

// ── Queries ──────────────────────────────────────────────────────────────────

test("lists are tenant-scoped, status-filtered and paginated; view permission required", async () => {
  const store = makeStore();
  const db = makeDb(store);
  const rival = buildContext({ userId: "usr_rival", tenantId: "tnt_rival", schoolId: "sch_rival" });

  await createEnquiry(buildContext(), db, baseEnquiry);
  await createEnquiry(rival, db, baseEnquiry);

  const decided = await createApplication(buildContext(), db, baseApplication);
  await decideApplication(buildContext(), db, String(decided.id), { decision: "UNDER_REVIEW" });
  await createApplication(buildContext(), db, baseApplication); // stays RECEIVED
  await createApplication(rival, db, { ...baseApplication, targetClassGroupId: "cls_9" });

  const demoEnquiries = await listEnquiries(buildContext(), db, {});
  assert.equal(demoEnquiries.total, 1);
  assert.equal(demoEnquiries.page, 1);
  assert.equal(demoEnquiries.pageSize, 20);
  const rivalEnquiries = await listEnquiries(rival, db, {});
  assert.equal(rivalEnquiries.total, 1);
  assert.notEqual(String(rivalEnquiries.rows[0]?.id), String(demoEnquiries.rows[0]?.id));

  const received = await listApplications(buildContext(), db, { status: "RECEIVED" });
  assert.equal(received.total, 1);
  const all = await listApplications(buildContext(), db, {});
  assert.equal(all.total, 2);
  const rivalApplications = await listApplications(rival, db, {});
  assert.equal(rivalApplications.total, 1);
  const paged = await listApplications(buildContext(), db, { page: 2, pageSize: 1 });
  assert.equal(paged.total, 2);
  assert.equal(paged.rows.length, 1);
  assert.equal(paged.page, 2);
  assert.equal(paged.pageSize, 1);

  await assert.rejects(
    () => listApplications(buildContext({ permissions: new Set(["learners.view"]) }), db, {}),
    ForbiddenError,
  );
  await assert.rejects(
    () => listEnquiries(buildContext({ permissions: new Set(["learners.view"]) }), db, {}),
    ForbiddenError,
  );
});
