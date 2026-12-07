/**
 * Boot/health probe — no session, no tenancy, no database. Reachable
 * through the middleware matcher exception; used by CI and the sandbox
 * boot test.
 */
export function GET() {
  return Response.json({
    ok: true,
    service: "schoolmansys",
    time: new Date().toISOString(),
  });
}
