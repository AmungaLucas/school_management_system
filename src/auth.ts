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

        return { id: user.id, email: user.email, name: user.fullName };
      },
    }),
  ],
});
