/**
 * SchoolManSys - RBAC catalog invariants (Document 04 Sections 2.3-2.4).
 *
 * Runs WITHOUT a database: it validates the catalog JSON that prisma/seed.ts
 * applies, so a bad catalog fails tests before it can reach the database.
 *
 *   npm i -D vitest
 *   npx vitest run tests/rbac
 */
import { describe, it, expect } from "vitest";
import catalog from "../../prisma/rbac-catalog.json";

interface Permission {
  code: string;
  module: string;
  action: string;
  description: string;
}

interface Role {
  code: string;
  name: string;
  description: string;
  isSystem: boolean;
  permissions: string[] | "ALL_NON_PLATFORM";
}

const permissions = catalog.permissions as Permission[];
const roles = catalog.roles as Role[];
const permissionCodes = permissions.map((p) => p.code);

const MODULE_WHITELIST = [
  "platform", "identity", "school", "learners",
  "admissions", "attendance", "assessment", "finance",
];

function resolvedPermissions(role: Role): string[] {
  return role.permissions === "ALL_NON_PLATFORM"
    ? permissionCodes.filter((code) => !code.startsWith("platform."))
    : role.permissions;
}

describe("permission catalog", () => {
  it("has globally unique permission codes", () => {
    const seen = new Set<string>();
    for (const code of permissionCodes) {
      expect(seen.has(code), `duplicate permission code: ${code}`).toBe(false);
      seen.add(code);
    }
  });

  it("uses module.area.action code format from Document 04", () => {
    const pattern = /^[a-z_]+(\.[a-z_]+){1,2}$/;
    for (const code of permissionCodes) {
      expect(pattern.test(code), `bad code format: ${code}`).toBe(true);
    }
  });

  it("keeps every permission inside the MVP module whitelist", () => {
    for (const p of permissions) {
      expect(MODULE_WHITELIST, `unknown module: ${p.module}`).toContain(p.module);
    }
  });

  it("gives every permission a non-empty description", () => {
    for (const p of permissions) {
      expect(p.description.trim().length).toBeGreaterThan(10);
    }
  });
});

describe("role matrix", () => {
  it("has unique role codes", () => {
    const codes = roles.map((r) => r.code);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("only grants permissions that exist in the catalog", () => {
    const known = new Set(permissionCodes);
    for (const role of roles) {
      for (const code of resolvedPermissions(role)) {
        expect(known.has(code), `role ${role.code} grants unknown permission ${code}`).toBe(true);
      }
    }
  });

  it("grants SCHOOL_OWNER every non-platform permission and nothing else", () => {
    const owner = roles.find((r) => r.code === "SCHOOL_OWNER");
    expect(owner).toBeDefined();
    const expected = permissionCodes.filter((code) => !code.startsWith("platform."));
    expect(resolvedPermissions(owner!).sort()).toEqual([...expected].sort());
  });

  it("never grants platform permissions to school roles", () => {
    for (const role of roles.filter((r) => r.code !== "PLATFORM_ADMIN")) {
      for (const code of resolvedPermissions(role)) {
        expect(code.startsWith("platform."), `role ${role.code} grants ${code}`).toBe(false);
      }
    }
  });

  it("grants PARENT only view-scoped permissions", () => {
    const parent = roles.find((r) => r.code === "PARENT");
    expect(parent).toBeDefined();
    for (const code of resolvedPermissions(parent!)) {
      expect(code.endsWith(".view"), `PARENT must only hold .view permissions, got ${code}`).toBe(true);
    }
  });

  it("gives every MVP role at least the shared school context permission", () => {
    // school.settings.view is the baseline staff context permission.
    for (const role of roles.filter((r) => r.code !== "PARENT")) {
      expect(resolvedPermissions(role), `role ${role.code} lacks school.settings.view`)
        .toContain("school.settings.view");
    }
  });
});
