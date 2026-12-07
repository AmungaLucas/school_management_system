#!/usr/bin/env python3
"""SchoolManSys - RBAC catalog consistency checker (run anywhere, no DB).

Validates prisma/rbac-catalog.json against prisma/schema.prisma:
  1. Catalog structure: unique codes, code format, non-empty descriptions.
  2. Module -> table mapping: every permission module maps to tables that
     actually exist in the schema (@@map names).
  3. Role matrix: role codes resolve, SCHOOL_OWNER == all non-platform codes,
     PARENT holds only .view codes, no platform codes outside the console.
Exit code 0 = consistent, 1 = violations found.
"""
import json
import re
import sys

CATALOG = "/home/z/my-project/download/schoolmansys-mvp/prisma/rbac-catalog.json"
SCHEMA = "/home/z/my-project/download/schoolmansys-mvp/prisma/schema.prisma"

# Permission module -> tables that must exist in the schema (@@map names).
MODULE_TABLES = {
    "platform": ["tenants", "tenant_domains", "schools", "campuses"],
    "identity": ["users", "user_credentials", "user_sessions", "school_memberships",
                 "roles", "permissions", "role_permissions", "membership_roles",
                 "invitations", "audit_logs"],
    "school": ["academic_years", "academic_terms", "education_levels", "classes",
               "learning_areas", "learner_enrolments", "timetable_slots"],
    "learners": ["learners", "learner_identifiers", "learner_custom_field_definitions",
                 "learner_custom_field_values", "guardians", "guardian_links",
                 "emergency_contacts", "staff", "staff_assignments"],
    "admissions": ["admission_enquiries", "admission_applications", "admission_decisions"],
    "attendance": ["attendance_sessions", "attendance_records"],
    "assessment": ["assessment_periods", "assessment_records"],
    "finance": ["fee_categories", "fee_structures", "fee_structure_items",
                "learner_fee_assignments", "invoices", "invoice_items", "payments",
                "payment_allocations", "receipts", "subscriptions"],
}

CODE_PATTERN = re.compile(r"^[a-z_]+(\.[a-z_]+){1,2}$")

def main():
    errors = []
    with open(CATALOG, encoding="utf-8") as f:
        catalog = json.load(f)
    with open(SCHEMA, encoding="utf-8") as f:
        schema = f.read()

    mapped_tables = set(re.findall(r'@@map\("([a-z_]+)"\)', schema))
    permissions = catalog["permissions"]
    roles = catalog["roles"]
    codes = [p["code"] for p in permissions]

    print(f"catalog: {len(permissions)} permissions, {len(roles)} roles, version {catalog['version']}")

    seen = set()
    for code in codes:
        if code in seen:
            errors.append(f"duplicate permission code: {code}")
        seen.add(code)
        if not CODE_PATTERN.match(code):
            errors.append(f"bad code format: {code}")

    for p in permissions:
        if p["module"] not in MODULE_TABLES:
            errors.append(f"unknown module: {p['module']} ({p['code']})")
            continue
        for table in MODULE_TABLES[p["module"]]:
            if table not in mapped_tables:
                errors.append(f"module '{p['module']}' references table '{table}' missing from schema")
        if not p.get("description") or len(p["description"].strip()) < 10:
            errors.append(f"thin description on {p['code']}")

    role_codes = [r["code"] for r in roles]
    if len(role_codes) != len(set(role_codes)):
        errors.append("duplicate role codes")

    all_non_platform = [c for c in codes if not c.startswith("platform.")]
    for role in roles:
        granted = (all_non_platform if role["permissions"] == "ALL_NON_PLATFORM"
                   else role["permissions"])
        unknown = [c for c in granted if c not in seen]
        if unknown:
            errors.append(f"role {role['code']} grants unknown permissions: {unknown}")
        if role["code"] == "SCHOOL_OWNER":
            if sorted(granted) != sorted(all_non_platform):
                errors.append("SCHOOL_OWNER must equal ALL non-platform permissions")
        if role["code"] != "PLATFORM_ADMIN":
            leaks = [c for c in granted if c.startswith("platform.")]
            if leaks:
                errors.append(f"role {role['code']} leaks platform permissions: {leaks}")
        if role["code"] == "PARENT":
            bad = [c for c in granted if not c.endswith(".view")]
            if bad:
                errors.append(f"PARENT holds non-view permissions: {bad}")

    counts = {m: len([p for p in permissions if p["module"] == m]) for m in MODULE_TABLES}
    print("permissions per module:", {m: n for m, n in counts.items()})
    for role in roles:
        granted = (all_non_platform if role["permissions"] == "ALL_NON_PLATFORM"
                   else role["permissions"])
        print(f"  role {role['code']:<18} -> {len(granted)} permissions")

    if errors:
        print("\nVIOLATIONS:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("\nOK: catalog consistent with schema")

if __name__ == "__main__":
    main()
