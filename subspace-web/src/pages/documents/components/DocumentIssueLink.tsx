import { Link } from "@tanstack/react-router";

import { StateIcon } from "@/components/patterns/StateIcon.tsx";

import type { DocumentIssue } from "@/integrations/documents/types.ts";

export interface DocumentIssueLinkProps {
  readonly issue: DocumentIssue;
}

/** The document's issue: its state, key and title, as one link. */
export function DocumentIssueLink({ issue }: DocumentIssueLinkProps) {
  return (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: issue.identifier }}
      className="mt-2 flex items-start gap-2 rounded-sm text-[13px] hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <span className="mt-0.5">
        <StateIcon type={issue.state.type} name={issue.state.name} />
      </span>
      <span>
        <strong className="font-semibold text-strong">
          {issue.identifier}
        </strong>{" "}
        {issue.title}
      </span>
    </Link>
  );
}
