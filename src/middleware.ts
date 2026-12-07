/**
 * SchoolManSys - edge middleware (route-handlers.md §1/§2 security rules).
 *
 * Runs the EDGE-SAFE auth slice (auth.config.ts — no Prisma on the edge):
 *   - authenticated            → next()
 *   - unauthenticated /api/*   → §4 401 envelope (same shape the routes emit)
 *   - unauthenticated page     → redirect to the Auth.js sign-in endpoint
 *
 * The tenant boundary itself is resolved INSIDE the handlers
 * (tenantFromRequest + resolveTenantContext) — middleware only asserts
 * authentication, never tenancy.
 */
import NextAuth from "next-auth";
import { NextResponse } from "next/server";
import { authConfig } from "./auth.config.ts";

const { auth } = NextAuth(authConfig);

export default auth((req) => {
  const { pathname } = req.nextUrl;
  if (req.auth) return NextResponse.next();

  if (pathname.startsWith("/api/")) {
    return NextResponse.json(
      { error: { code: "UNAUTHENTICATED", message: "Authentication required" } },
      { status: 401 },
    );
  }
  return NextResponse.redirect(new URL("/signin", req.nextUrl.origin));
});

export const config = {
  matcher: ["/((?!api/auth|api/health|api/billing/mpesa/callback|api/billing/paystack/webhook|invite|signin|password-reset|_next/static|_next/image|favicon.ico).*)"],
};
