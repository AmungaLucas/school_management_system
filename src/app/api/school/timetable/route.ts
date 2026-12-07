/**
 * Timetable: GET the week grid for a class group (?classGroupId), POST a slot
 * (school.timetable.manage). The POST accepts JSON or an HTML form submission
 * (screens use plain form POSTs - no client JS in the MVP).
 */
import { runTenantRoute, jsonResponse, prismaAdapter } from "../../../../lib/api.ts";
import { upsertTimetableSlot, listTimetable } from "../../../../modules/school-structure/service.ts";

async function readBody(request: Request): Promise<Record<string, string>> {
  const type = request.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    return (await request.json()) as Record<string, string>;
  }
  const form = await request.formData();
  const out: Record<string, string> = {};
  for (const [k, v] of form.entries()) out[k] = String(v);
  return out;
}

export const GET = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const url = new URL((req as Request).url);
    return jsonResponse(
      await listTimetable(ctx, prismaAdapter, {
        termId: url.searchParams.get("termId") ?? undefined,
        classGroupId: url.searchParams.get("classGroupId") ?? undefined,
      }),
    );
  });

export const POST = (request: Request) =>
  runTenantRoute(request, async (ctx, req) => {
    const body = await readBody(req as Request);
    const redirectTo = body.__redirect ?? "/timetable";
    try {
      await upsertTimetableSlot(ctx, prismaAdapter, {
        termId: body.termId,
        classGroupId: body.classGroupId,
        learningAreaId: body.learningAreaId,
        staffId: body.staffId || undefined,
        dayOfWeek: Number(body.dayOfWeek),
        startTime: body.startTime,
        endTime: body.endTime,
        classroom: body.classroom || undefined,
      });
    } catch (err) {
      if (redirectTo) {
        const message = err instanceof Error ? err.message : "Timetable slot rejected";
        return Response.redirect(new URL(`${redirectTo}?error=${encodeURIComponent(message)}`, (req as Request).url), 303);
      }
      throw err;
    }
    if (redirectTo) {
      return Response.redirect(new URL(`${redirectTo}?saved=1`, (req as Request).url), 303);
    }
    return jsonResponse({ saved: true }, 201);
  });
