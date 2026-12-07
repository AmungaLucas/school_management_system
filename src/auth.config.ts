/**
 * SchoolManSys - Auth.js configuration, EDGE-SAFE slice (no Prisma, no Node
 * crypto imports). src/middleware.ts builds a NextAuth instance from THIS
 * object to decode session cookies on the edge; src/auth.ts (Node runtime)
 * adds the Credentials provider with the Prisma-backed authorize callback.
 * Keep both halves in sync via the spread in auth.ts.
 */
import type { NextAuthConfig } from "next-auth";

export const authConfig = {
  // Production (next start) does not implicitly trust the host header —
  // behind a trusted proxy the app repo pins AUTH_URL instead.
  trustHost: true,
  session: { strategy: "jwt" },
  providers: [], // Credentials provider is added in auth.ts (Node runtime)
  callbacks: {
    jwt({ token, user }) {
      if (user) token.userId = (user as { id?: string }).id;
      return token;
    },
    session({ session, token }) {
      if (session.user && token.userId) {
        (session.user as { id?: string }).id = token.userId as string;
      }
      return session;
    },
  },
} satisfies NextAuthConfig;
