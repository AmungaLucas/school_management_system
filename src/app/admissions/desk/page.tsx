/** /admissions/desk — AdmissionsDeskScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { listApplicationDecisions, listApplications, listEnquiries } from "../../../modules/admissions/service.ts";
import { AdmissionsDeskScreen, type ApplicationRowInfo, type DecisionRowInfo, type EnquiryRowInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Ns = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

export default async function AdmissionsDeskPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const ctx = await getTenantContext();
  const sp = await searchParams;

  const enquiryRows = (await listEnquiries(ctx, adapter, { page: 1, pageSize: 20 })).rows;
  const enquiries: EnquiryRowInfo[] = (enquiryRows as Record<string, unknown>[]).map((r) => ({
    id: S(r.id), enquirerName: S(r.enquirerName), learnerName: Ns(r.learnerName),
    phoneNumber: S(r.phoneNumber), status: S(r.status), nextFollowUpAt: Ns(r.nextFollowUpAt),
  }));

  const applicationRows = (await listApplications(ctx, adapter, { page: 1, pageSize: 20 })).rows;
  const applications: ApplicationRowInfo[] = (applicationRows as Record<string, unknown>[]).map((r) => ({
    id: S(r.id), applicationNumber: S(r.applicationNumber),
    applicantName: [r.firstName, r.lastName].filter(Boolean).join(" "),
    status: S(r.status), decidedAt: Ns(r.decidedAt),
  }));

  let selected: AdmissionsDeskProps["selectedApplication"] = null;
  if (sp.applicationId) {
    const app = await adapter.findApplicationById(sp.applicationId);
    if (app) {
      const decisions = (await listApplicationDecisions(ctx, adapter, sp.applicationId)) as unknown as Record<string, unknown>[];
      const decisionRows: DecisionRowInfo[] = decisions.map((d) => ({
        decision: S(d.decision), notes: Ns(d.notes),
        decidedAt: d.decidedAt instanceof Date ? d.decidedAt.toISOString() : S(d.decidedAt),
        decidedByName: Ns(d.decidedByUserId),
      }));
      const target = app.targetClassGroupId ? await adapter.findClassGroupById(String(app.targetClassGroupId)) : null;
      selected = {
        id: String(app.id),
        applicantName: [app.firstName, app.lastName].filter(Boolean).join(" "),
        targetClassName: target?.name ?? null,
        decisions: decisionRows,
      };
    }
  }

  return (
    <AdmissionsDeskScreen
      enquiries={enquiries}
      applications={applications}
      selectedApplication={selected}
      perms={ctx.permissions}
    />
  );
}

type AdmissionsDeskProps = Parameters<typeof AdmissionsDeskScreen>[0];

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
