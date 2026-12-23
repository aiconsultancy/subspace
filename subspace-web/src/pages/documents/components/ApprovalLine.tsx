import { Link } from "@tanstack/react-router";

import { textLinkClass } from "@/components/patterns/classes.ts";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { approvalStateLabel } from "@/pages/documents/document-view.ts";

import type { RevisionApprovalStatus } from "@/integrations/documents/types.ts";
import type { DocumentPageState } from "@/pages/documents/use-document-page.ts";

function requirement(status: RevisionApprovalStatus) {
  if (!status.required) return "This project does not require human approval.";

  if (!status.appliesToCurrentRevision)
    return "Human approval applies only to the latest active revision.";

  if (status.satisfiesCurrentRule) return "Human approval requirement met.";

  if (status.status === "missing")
    return "Human approval required. No decision has been proposed.";

  return "Human approval is still required under the current project rules.";
}

function reviewers(status: RevisionApprovalStatus) {
  if (status.approvers.length === 0) return "Any eligible person can approve.";

  const names = status.approvers.map((person) => {
    if (!person.eligible) return "Ineligible reviewer";
    const name = person.displayName ?? "Eligible reviewer";

    return person.approved ? `${name} (approved)` : name;
  });

  const group =
    status.mode === "all" ? "All must approve" : "Any one can approve";

  const label = status.approvers.length === 1 ? "Approver" : group;

  return `${label}: ${names.join(", ")}`;
}

interface ApprovalLineProps {
  readonly revision: number;
  readonly query: DocumentPageState["approvals"];
}

export function ApprovalLine({ revision, query }: ApprovalLineProps) {
  const status = query.data;

  if (query.isPending)
    return <Skeleton count={1} label="Loading human approval requirements" />;

  if (query.isError || status?.revision !== revision)
    return (
      <p className="mt-3 text-muted-foreground">
        Human approval requirements are unavailable for this revision.
      </p>
    );

  const decision = status.decisionReference;

  return (
    <div className="mt-3 space-y-1 border-t border-line pt-3">
      <p className="font-medium">{requirement(status)}</p>
      {status.appliesToCurrentRevision ? <p>{reviewers(status)}</p> : null}
      {status.missingScreenshot ? (
        <p>This revision still needs a design screenshot.</p>
      ) : null}
      {status.previousProject ? (
        <p>
          The decision belongs to a previous project and does not count here.
        </p>
      ) : null}
      {decision === null ? null : (
        <p>
          Approval decision:{" "}
          <Link
            to="/decisions/$decisionId"
            params={{ decisionId: decision }}
            className={textLinkClass}
          >
            {decision}
          </Link>
          {` · ${approvalStateLabel(status.status)}`}
        </p>
      )}
    </div>
  );
}
