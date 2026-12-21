/**
 * SchoolManSys - Auth.js v5 wiring (route-handlers.md §1). The JWT carries
 * the User.id (central identity); memberships are resolved per tenant on
 * every request by resolveTenantContext — never stored in the token.
 *
 * Password verification uses the identity module's scrypt verifyPassword
 * (UserCredential.passwordHash, scrypt:<saltHex>:<hashHex>) — no bcryptjs.
 */
import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { authConfig } from "./auth.config.ts";
import { prisma } from "./lib/prisma.ts";
import { verifyPassword } from "./modules/identity/service.ts";

export const { handlers, auth, signIn, signOut } = NextAuth({
  ...authConfig,
  providers: [
    Credentials({
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials) {
        const email = String(credentials?.email ?? "");
        const password = String(credentials?.password ?? "");
        if (!email || !password) return null;

        const user = await prisma.user.findUnique({ where: { email } });
        if (!user || user.status !== "ACTIVE") return null;

        const credential = await prisma.userCredential.findUnique({
          where: { userId: user.id },
        });
        if (!credential || !verifyPassword(password, credential.passwordHash)) return null;

        // Role hints for post-sign-in routing: platform admins go to the
        // tenant console, activated guardians to the parent portal, staff to
        // the module map. Memberships themselves stay per-request.
        const isParent = (await prisma.guardian.count({ where: { userId: user.id } })) > 0;
        return {
          id: user.id, email: user.email, name: user.fullName,
          isPlatformAdmin: user.isPlatformAdmin, isParent,
        };
      },
    }),
  ],
  callbacks: {
    jwt({ token, user }) {
      if (user) {
        token.isPlatformAdmin = Boolean((user as { isPlatformAdmin?: boolean }).isPlatformAdmin);
        token.isParent = Boolean((user as { isParent?: boolean }).isParent);
      }
      return token;
    },
    session({ session, token }) {
      if (session.user) {
        // Auth.js v5 does NOT map token.sub into session.user.id by default -
        // every server-side context resolver needs the id, so set it here.
        (session.user as { id?: string }).id = String(token.sub ?? "");
        (session.user as { isPlatformAdmin?: boolean }).isPlatformAdmin = Boolean(token.isPlatformAdmin);
        (session.user as { isParent?: boolean }).isParent = Boolean(token.isParent);
      }
      return session;
    },
  },
});
