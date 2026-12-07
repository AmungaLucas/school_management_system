/**
 * Branded sign-in page (audit Ch.5 §5.1 P0): the middleware redirects every
 * unauthenticated page visit here (auth.config.ts pages.signIn); the Auth.js
 * Credentials provider does the actual verification.
 */
import { SignInForm } from "./signin-form.tsx";

export const dynamic = "force-dynamic";

export default async function SignInPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  return (
    <main className="page auth-page">
      <SignInForm error={sp.error === "1" || sp.error === "CredentialsSignin"} />
    </main>
  );
}
