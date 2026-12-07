/** /learners/new — RegisterLearnerScreen loader (reference server page). */
import { getTenantContext } from "../../../lib/tenancy/tenant-context.ts";
import { buildPrismaAdapter } from "../../../adapters/prisma-adapter.ts";
import { prisma } from "../../../lib/prisma.ts";
import { RegisterLearnerScreen } from "./screen.tsx";

const adapter = buildPrismaAdapter(prisma);

export default async function RegisterLearnerPage() {
  const ctx = await getTenantContext();
  const classes = await adapter.listClassGroups(ctx.tenantId);
  return (
    <RegisterLearnerScreen
      classes={classes.map((c) => ({ id: c.id, name: c.name }))}
      perms={ctx.permissions}
    />
  );
}

// Per-request page: renders against the resolved tenant context (never prerendered).
export const dynamic = "force-dynamic";
