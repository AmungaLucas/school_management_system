/**
 * POST /api/learners/import - CSV bulk import (learners.create). Body:
 * {"csv": "...", "dryRun": true|false}. dryRun validates every row and writes
 * nothing; the real run registers learners row by row (bad rows are skipped
 * and reported, never fatal).
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { importLearners } from "../../../../modules/learners/import.ts";

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const body = (await (req as Request).json()) as { csv?: string; dryRun?: boolean; classGroupId?: string };
    return jsonResponse(await importLearners(ctx, prismaAdapter, { csv: String(body.csv ?? ""), dryRun: body.dryRun === true, classGroupId: String(body.classGroupId ?? "") }));
  });
