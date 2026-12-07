/** Shared not-found / not-linked card for the parent portal. */
import { Section } from "../../ui/kit.tsx";

export function NotFoundCard({ what }: { what: string }) {
  return (
    <Section title="Not available">
      <p>{what}.</p>
      <p className="hint">If you believe this is an error, contact the school office.</p>
    </Section>
  );
}
