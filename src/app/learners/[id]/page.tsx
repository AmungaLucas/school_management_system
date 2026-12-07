/** /learners/[id] — LearnerDetailScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { getLearner } from "../../../modules/learners/service.ts";
import { LearnerDetailScreen, type LearnerDetailInfo } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

const S = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const Ns = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));

export default async function LearnerDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getTenantContext();
  const { id } = await params;
  const learner = await getLearner(ctx, adapter, id) as Record<string, unknown>;
  const classGroups = await adapter.listClassGroups(ctx.tenantId);
  const info: LearnerDetailInfo = {
    id: S(learner.id),
    admissionNumber: S(learner.admissionNumber),
    firstName: S(learner.firstName),
    middleName: Ns(learner.middleName),
    lastName: S(learner.lastName),
    dateOfBirth: Ns(learner.dateOfBirth),
    gender: Ns(learner.gender),
    status: S(learner.status),
    admissionDate: Ns(learner.admissionDate),
    classGroupName: learner.classGroupId
      ? classGroups.find((c) => c.id === S(learner.classGroupId))?.name ?? null
      : null,
  };
  return <LearnerDetailScreen learner={info} perms={ctx.permissions} />;
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
