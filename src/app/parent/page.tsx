/**
 * Parent portal home (audit Ch.5 §5.4 P1): the read-only view that makes
 * parent invitations useful. A parent lands here after sign-in and sees the
 * children linked to their guardian account - nothing else. Access control is
 * the GuardianLink itself: the portal loaders scope every query to links the
 * signed-in guardian actually holds.
 */
import { getTenantContext } from "../../lib/tenancy/tenant-context.ts";
import { prismaAdapter } from "../../lib/api.ts";
import { listChildrenForGuardian } from "../../modules/portal/service.ts";
import { Page, Section, Table, Badge } from "../../ui/kit.tsx";

export const dynamic = "force-dynamic";

export default async function ParentHomePage() {
  const ctx = await getTenantContext();
  const children = await listChildrenForGuardian(prismaAdapter, ctx.userId);

  return (
    <Page title="Parent portal" subtitle="Fees, attendance and results for your children - read-only.">
      {children.length === 0 ? (
        <Section title="No children linked">
          <p>
            Your account is not yet linked to a learner. The school office links guardian accounts to learners - ask
            at the office with your phone number.
          </p>
        </Section>
      ) : (
        <Section title="Your children">
          <Table
            columns={["Admission No.", "Name", "Class", "Status", "Open"]}
            rows={children.map((c) => [
              c.admissionNumber,
              c.name,
              c.classGroupName ?? "—",
              <Badge key={c.id} status={c.status} />,
              <a key={`a-${c.id}`} className="btn" href={`/parent/${c.id}`}>Fees · Attendance · Results</a>,
            ])}
          />
        </Section>
      )}
    </Page>
  );
}
