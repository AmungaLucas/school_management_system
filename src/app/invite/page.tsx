/**
 * Invite-acceptance page (audit Ch.5 §5.1 P0): the middleware-reserved public
 * /invite route. Completes the loop the invitations module was built for -
 * the API and hashed single-use tokens already existed; this page consumes
 * them. Public by design (the invitee has no session yet).
 */
import { InviteAcceptForm } from "./invite-accept-form.tsx";

export const dynamic = "force-dynamic";

export default async function InvitePage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const sp = await searchParams;
  return (
    <main className="page auth-page">
      <InviteAcceptForm initialToken={sp.token ?? ""} />
    </main>
  );
}
