/**
 * Password-reset page (audit Ch.5 §5.1 P0): public, consumes the single-use
 * token minted by POST /api/identity/password-reset (admin action from the
 * Team screen) and closes the account self-recovery gap.
 */
import { PasswordResetForm } from "./password-reset-form.tsx";

export const dynamic = "force-dynamic";

export default async function PasswordResetPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  return (
    <main className="page auth-page">
      <PasswordResetForm initialToken={sp.token ?? ""} />
    </main>
  );
}
