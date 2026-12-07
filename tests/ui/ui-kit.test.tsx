/**
 * UI kit smoke tests — pure components render with renderToString (no React
 * state anywhere in the kit, so this is exact).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { renderToString } from "react-dom/server";
import {
  Badge,
  Chip,
  Perm,
  Section,
  Table,
  formatDate,
  formatKES,
  hasPerm,
} from "../../src/ui/kit.tsx";

const J = (el: React.ReactElement) => renderToString(el);

test("formatKES renders exact 2-decimal KES amounts", () => {
  assert.equal(formatKES(15000.75), "KES 15,000.75");
  assert.equal(formatKES(0), "KES 0.00");
  assert.equal(formatKES(12000.5), "KES 12,000.50");
  assert.equal(formatKES(1234567.89), "KES 1,234,567.89");
  assert.equal(formatKES(null), "KES —");
  assert.equal(formatKES(undefined), "KES —");
});

test("hasPerm accepts Set or array and Perm removes actions without the code", () => {
  assert.equal(hasPerm(new Set(["learners.view"]), "learners.create"), false);
  assert.equal(hasPerm(["learners.view", "learners.create"], "learners.create"), true);
  assert.equal(hasPerm(undefined, "anything"), false);

  const granted = J(<Perm perms={["finance.fees.manage"]} perm="finance.fees.manage"><button>Go</button></Perm>);
  assert.ok(granted.includes("Go"));
  const denied = J(<Perm perms={new Set<string>()} perm="finance.fees.manage"><button>Go</button></Perm>);
  assert.equal(denied, "");
});

test("Badge maps lifecycle statuses to tones and humanizes the label", () => {
  assert.ok(J(<Badge status="PAID" />).includes("badge-green"));
  assert.ok(J(<Badge status="PARTIALLY_PAID" />).includes("badge-blue"));
  assert.ok(J(<Badge status="PARTIALLY_PAID" />).includes("PARTIALLY PAID"));
  assert.ok(J(<Badge status="CANCELLED" />).includes("badge-red"));
  assert.ok(J(<Badge status="DRAFT" />).includes("badge-amber"));
  assert.ok(J(<Badge status="SOMETHING_NEW" />).includes("badge-gray"));
});

test("Chip supports the active state", () => {
  assert.ok(J(<Chip label="OPEN" active />).includes("chip-active"));
  assert.ok(!J(<Chip label="OPEN" />).includes("chip-active"));
});

test("Table renders rows + footer, and the empty state when there are none", () => {
  const filled = J(
    <Table columns={["A", "B"]} rows={[["1", "2"], ["3", "4"]]} footer={<span>Sum 10</span>} />,
  );
  assert.ok(filled.includes("1") && filled.includes("4") && filled.includes("Sum 10"));
  const empty = J(<Table columns={["A"]} rows={[]} empty="No learners match" />);
  assert.ok(empty.includes("No learners match") && !empty.includes("<table"));
});

test("Section renders title, description and actions", () => {
  const html = J(
    <Section title="Items" description="Running total recomputes" actions={<button>Save</button>}>
      <p>body</p>
    </Section>,
  );
  assert.ok(html.includes("Items") && html.includes("Running total recomputes") && html.includes("Save") && html.includes("body"));
});

test("formatDate slices ISO dates and dashes nulls", () => {
  assert.equal(formatDate("2026-12-07T09:30:00.000Z"), "2026-12-07");
  assert.equal(formatDate(new Date("2026-06-30T00:00:00Z")), "2026-06-30");
  assert.equal(formatDate(null), "—");
  assert.equal(formatDate(undefined), "—");
});
