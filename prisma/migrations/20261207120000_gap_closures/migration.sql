-- SchoolManSys — schema-gap closure migration (MySQL 8)
-- Applies the consolidated gaps from BUILD_REPORT.md. Hand-written to match
-- prisma/schema.prisma exactly; tables use the snake_case @@map names,
-- columns keep the Prisma camelCase names.
--
-- Pre-flight: the fee_structures unique in Gap 2a can fail on legacy data
-- that pre-dates the service pre-check. Find offenders first:
--   SELECT tenantId, schoolId, termId, classGroupId, name, COUNT(*) c
--   FROM fee_structures GROUP BY tenantId, schoolId, termId, classGroupId, name
--   HAVING c > 1;

-- ── Gap 1: admissions columns + CONVERTED enum value ────────────────────────
ALTER TABLE `admission_applications`
  MODIFY COLUMN `status` ENUM('RECEIVED','UNDER_REVIEW','INTERVIEW_SCHEDULED','WAITLISTED','ACCEPTED','CONVERTED','REJECTED','WITHDRAWN') NOT NULL DEFAULT 'RECEIVED';

ALTER TABLE `admission_applications`
  ADD COLUMN `enquiryId` VARCHAR(191) NULL,
  ADD COLUMN `targetClassGroupId` VARCHAR(191) NULL,
  ADD COLUMN `guardianName` VARCHAR(191) NULL,
  ADD COLUMN `guardianPhone` VARCHAR(191) NULL,
  ADD COLUMN `previousSchool` VARCHAR(191) NULL;

ALTER TABLE `admission_applications`
  ADD INDEX `admission_applications_enquiryId_idx`(`enquiryId`),
  ADD INDEX `admission_applications_targetClassGroupId_idx`(`targetClassGroupId`);

ALTER TABLE `admission_applications`
  ADD CONSTRAINT `admission_applications_enquiryId_fkey`
    FOREIGN KEY (`enquiryId`) REFERENCES `admission_enquiries`(`id`) ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT `admission_applications_targetClassGroupId_fkey`
    FOREIGN KEY (`targetClassGroupId`) REFERENCES `classes`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- ── Gap 2a: fee structure uniqueness + campus/notes columns ─────────────────
ALTER TABLE `fee_structures`
  ADD COLUMN `campusId` VARCHAR(191) NULL,
  ADD COLUMN `notes` LONGTEXT NULL;

ALTER TABLE `fee_structures`
  ADD CONSTRAINT `fee_structures_campusId_fkey`
    FOREIGN KEY (`campusId`) REFERENCES `campuses`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE `fee_structures`
  ADD UNIQUE INDEX `fee_structures_tenantId_schoolId_termId_classGroupId_name_key`
    (`tenantId`, `schoolId`, `termId`, `classGroupId`, `name`);
-- NULL classGroupId rows stay mutually distinct in MySQL — the service
-- pre-check is the backstop for school-wide structures (see schema comment).

-- ── Gap 2b: active-only fee-assignment uniqueness + validity window ─────────
ALTER TABLE `learner_fee_assignments`
  ADD COLUMN `startDate` DATE NULL,
  ADD COLUMN `endDate` DATE NULL,
  ADD COLUMN `activeKey` VARCHAR(191) NULL,
  DROP INDEX `learner_fee_assignments_tenantId_learnerId_feeStructureId_key`,
  ADD UNIQUE INDEX `learner_fee_assignments_activeKey_key`(`activeKey`),
  ADD INDEX `learner_fee_assignments_tenantId_learnerId_feeStructureId_idx`
    (`tenantId`, `learnerId`, `feeStructureId`);

-- Backfill: the old pair unique guaranteed at most one row per
-- learner+structure, so every ACTIVE row can take the key; CANCELLED rows
-- stay NULL, which MySQL unique indexes allow in multiples.
UPDATE `learner_fee_assignments`
  SET `activeKey` = CONCAT(`tenantId`, ':', `learnerId`, ':', `feeStructureId`)
  WHERE `status` = 'ACTIVE' AND `activeKey` IS NULL;

-- ── Gap 3: remaining columns the API already validated ──────────────────────
ALTER TABLE `fee_structure_items` ADD COLUMN `sortOrder` INTEGER NULL;
ALTER TABLE `attendance_sessions` ADD COLUMN `note` LONGTEXT NULL;

-- ── Gaps 4–6: no DDL on purpose ─────────────────────────────────────────────
-- Gap 4 (staffId bridging): TenantContext.staffId is resolved membership→staff
--   by the adapter; Staff.userId already exists in the schema.
-- Gap 5 (own-class scoping for registers/marks): app-layer, post-MVP
--   (needs StaffAssignment queries).
-- Gap 6 (revoked-membership re-onboarding): product decision, no DDL.
