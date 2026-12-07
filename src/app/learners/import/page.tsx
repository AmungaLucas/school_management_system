/**
 * CSV learner import screen (audit Ch.5 §5.4 P1) - the term-start onboarding
 * path. Permission gate mirrors the learners module: learners.create.
 */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { prismaAdapter } from "../../../lib/api.ts";
import { Page, Section, hasPerm } from "../../../ui/kit.tsx";
import { LearnerImportPanel } from "./import-panel.tsx";
import { ForbiddenCard } from "../../forbidden.tsx";

export const dynamic = "force-dynamic";

export default async function LearnerImportPage() {
  const ctx = await getTenantContext();
  if (!hasPerm(ctx.permissions, "learners.create")) return <ForbiddenCard />;
  const classGroups = await prismaAdapter.listClassGroups(ctx.tenantId);
  return (
    <Page
      title="Import learners (CSV)"
      subtitle="Bulk-enrol learners at term start. Dry-run first, then commit - bad rows are skipped and reported, good rows are kept."
    >
      <Section title="How it works">
        <p>
          Each row goes through the same validation and admission-number generation as the single-learner form, so
          duplicates and malformed rows behave exactly like the UI form. Guardian columns create or reuse guardians by
          phone number and link them as primary contacts.
        </p>
      </Section>
      <LearnerImportPanel classGroups={classGroups.map((g) => ({ id: g.id, name: g.name }))} />
    </Page>
  );
}
