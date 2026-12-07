/**
 * Landing page — static (no service/adapter imports, no tenancy required).
 * The middleware redirects unauthenticated visitors to sign-in before this
 * renders; an authenticated user sees the module map.
 */
const MODULES: Array<[string, string, Array<[string, string]>]> = [
  ["People", "learners.view", [
    ["/learners", "Learners — register, enrol, guardian links"],
    ["/admissions/desk", "Admissions desk — enquiries to conversion"],
  ]],
  ["Academics", "attendance.take / assessment.record", [
    ["/attendance/register", "Attendance — daily register per class"],
    ["/assessment/marks", "Marks entry — per learner, area, period"],
    ["/school/setup", "School setup — years, terms, classes, areas"],
  ]],
  ["Finance", "finance.*", [
    ["/finance/fees/structures", "Fee structures — categories to totals"],
    ["/finance/fees/assignments", "Fee assignment — learner charges"],
    ["/finance/invoices/run", "Invoice run — issue per class or learner"],
    ["/finance/payments", "Payment desk — M-Pesa, allocation, receipts"],
  ]],
  ["Administration", "identity.* / platform.*", [
    ["/team", "Team & access — invitations, memberships, audit"],
    ["/platform/tenants", "Platform console — tenant provisioning"],
  ]],
];

export default function HomePage() {
  return (
    <main className="page">
      <h1>SchoolManSys</h1>
      <p>
        The buildable first release: a multi-tenant school operating platform —
        enquire, apply, admit, enrol, register attendance, record assessment,
        invoice, collect through M-Pesa, allocate, receipt. Every screen is
        permission-gated server-side against the resolved tenant context.
      </p>
      <div className="grid">
        {MODULES.map(([group, perm, links]) => (
          <section key={group} className="card">
            <h2>{group}</h2>
            <p className="muted">{perm}</p>
            <ul>
              {links.map(([href, label]) => (
                <li key={href}><a href={href}>{label}</a></li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </main>
  );
}
