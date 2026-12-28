import { useResolvedRef } from "@/integrations/refs/queries.ts";
import { DocumentIssueLink } from "@/pages/documents/components/DocumentIssueLink.tsx";

import type { DocumentUse } from "@/integrations/documents/types.ts";

interface IssueUseProps {
  readonly use: DocumentUse;
}

/** An issue that links to a document. The API labels it "PLAT-12: Its title" and leaves out its state. */
export function IssueUse({ use: { label } }: IssueUseProps) {
  const [identifier = label, ...title] = label.split(": ");
  const issue = useResolvedRef({ kind: "issue", key: identifier });

  return (
    <DocumentIssueLink
      issue={{
        identifier,
        title: title.join(": "),
        state:
          issue?.kind === "issue"
            ? { type: issue.stateType, name: issue.stateName }
            : null,
      }}
    />
  );
}
