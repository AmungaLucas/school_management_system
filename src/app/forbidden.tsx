/** Shared "no permission" card - screens render this instead of the action UI. */
import { Section } from "../ui/kit.tsx";

export function ForbiddenCard({ what = "this screen" }: { what?: string }) {
  return (
    <Section title="Not permitted">
      <p>Your role does not include permission for {what}. Ask a school administrator if you need access.</p>
    </Section>
  );
}
