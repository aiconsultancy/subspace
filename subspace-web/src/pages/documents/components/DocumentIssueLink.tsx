import { Link } from "@tanstack/react-router";

import { StateIcon } from "@/components/patterns/StateIcon.tsx";

import type { DocumentIssue } from "@/integrations/documents/types.ts";

export interface DocumentIssueLinkProps {
  readonly issue: Pick<DocumentIssue, "identifier" | "title"> & {
    /** Null while it is not known. */
    readonly state: Pick<DocumentIssue["state"], "name" | "type"> | null;
  };
}

/** An issue that has or links to a document: its state, key and title, as one link. */
export function DocumentIssueLink({ issue }: DocumentIssueLinkProps) {
  return (
    <Link
      to="/issues/$issueKey"
      params={{ issueKey: issue.identifier }}
      className="mt-2 flex items-start gap-2 rounded-sm text-[13px] hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
    >
      <span className="mt-0.5 size-4 shrink-0">
        {issue.state === null ? null : (
          <StateIcon type={issue.state.type} name={issue.state.name} />
        )}
      </span>
      <span className="min-w-0 wrap-anywhere">
        <strong className="font-semibold text-strong">
          {issue.identifier}
        </strong>{" "}
        {issue.title}
      </span>
    </Link>
  );
}
