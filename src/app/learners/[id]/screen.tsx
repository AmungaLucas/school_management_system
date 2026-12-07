/**
 * Learner detail — CONTRACT §3/§4: biodata snapshot plus the Exit action,
 * rendered only for `learners.archive` holders. A learner from another tenant
 * never reaches this screen: getLearner answers 403 CROSS_TENANT_BLOCKED.
 */
import { Badge, Button, Field, Page, Perm, Section, Table, formatDate } from "../../../ui/kit.tsx";
import type { Perms } from "../../../ui/kit.tsx";

export interface LearnerDetailInfo {
  id: string;
  admissionNumber: string;
  firstName: string;
  middleName?: string | null;
  lastName: string;
  dateOfBirth?: string | null;
  gender?: string | null;
  status: string;
  admissionDate?: string | null;
  classGroupName?: string | null;
}

export const EXIT_STATUSES = ["GRADUATED", "TRANSFERRED_OUT", "WITHDRAWN", "ARCHIVED"];

export function LearnerDetailScreen({ learner, perms, conflict }: {
  learner: LearnerDetailInfo; perms: Perms; conflict?: string | null;
}) {
  return (
    <Page
      title={`${learner.firstName} ${learner.lastName}`.trim()}
      subtitle={`${learner.admissionNumber} · ${learner.classGroupName ?? "no class"}`}
      actions={<Badge status={learner.status} />}
    >
      {conflict ? <p className="conflict">{conflict}</p> : null}
      <Section title="Biodata">
        <Table
          columns={["Field", "Value"]}
          rows={[
            ["Admission number", learner.admissionNumber],
            ["Names", [learner.firstName, learner.middleName, learner.lastName].filter(Boolean).join(" ")],
            ["Date of birth", formatDate(learner.dateOfBirth ?? null)],
            ["Gender", learner.gender ? learner.gender : "—"],
            ["Joined", formatDate(learner.admissionDate ?? null)],
            ["Status", <Badge status={learner.status} />],
          ]}
        />
      </Section>
      <Perm perms={perms} perm="learners.archive">
        <Section
          title="Exit learner"
          description="POST /api/learners/:id/archive — withdraws the active enrolment (COMPLETED when graduated, TRANSFERRED_OUT otherwise) and writes learner.status_changed with before/after payloads. Archiving twice answers 409."
        >
          {learner.status !== "ACTIVE" ? (
            <p className="warn">Only ACTIVE learners can be exited — this learner is {learner.status}.</p>
          ) : (
            <form className="form-grid" method="post" action={`/api/learners/${learner.id}/archive`}>
              <Field label="Status" required>
                <select name="status">
                  {EXIT_STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g, " ")}</option>)}
                </select>
              </Field>
              <Field label="Reason" required><input name="reason" placeholder="Family relocated to Kisumu" /></Field>
              <Field label="Exit date" required><input type="date" name="exitDate" /></Field>
              <div className="field"><Button kind="danger">Exit learner</Button></div>
            </form>
          )}
        </Section>
      </Perm>
    </Page>
  );
}
