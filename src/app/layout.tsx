/**
 * App shell (reference layout for the Next.js App Router repository).
 * The tenant context is resolved by middleware (with-tenant glue) BEFORE any
 * page renders; server pages call getTenantContext() and render only the
 * actions the context's permission set allows.
 */
import "../ui/styles.css";

const NAV: Array<[string, Array<[string, string]>]> = [
  ["People", [
    ["/learners", "Learners"],
    ["/admissions/desk", "Admissions"],
  ]],
  ["Academics", [
    ["/attendance/register", "Attendance"],
    ["/assessment/marks", "Marks entry"],
    ["/school/setup", "School setup"],
  ]],
  ["Finance", [
    ["/finance/fees/structures", "Fee structures"],
    ["/finance/fees/assignments", "Fee assignment"],
    ["/finance/invoices/run", "Invoice run"],
    ["/finance/payments", "Payment desk"],
  ]],
  ["Administration", [
    ["/team", "Team & access"],
    ["/platform/tenants", "Platform console"],
  ]],
];

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>
        <div className="topbar">
          <div className="topbar-brand">
            <strong>SchoolManSys</strong>
            <span>MVP — multi-tenant school management</span>
          </div>
          <nav className="topnav">
            {NAV.map(([group, links]) => (
              <span key={group} style={{ display: "inline-flex", gap: 4 }}>
                <span className="nav-group">{group}</span>
                {links.map(([href, label]) => (
                  <a key={href} href={href}>{label}</a>
                ))}
              </span>
            ))}
          </nav>
        </div>
        {children}
      </body>
    </html>
  );
}
