import { useChangeDocumentLinks } from "@/integrations/documents/links.ts";

import { LinkProblem } from "./LinkProblem.tsx";
import { LinkedDocument } from "./LinkedDocument.tsx";

import type { DocumentListItem } from "@/integrations/documents/types.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

interface LinkedDocumentsProps {
  readonly issue: IssueDetail;
  readonly documents: readonly DocumentListItem[];
  readonly canChange: boolean;
  readonly onUnlinked: () => void;
}

const conflictText =
  "Someone else changed this issue. Check the list, then try again.";

/** The rows of the issue's documents, each with Unlink for an editor. */
export function LinkedDocuments({
  issue,
  documents,
  canChange,
  onUnlinked,
}: LinkedDocumentsProps) {
  const unlink = useChangeDocumentLinks(issue);

  const handleUnlink = (id: string) => {
    unlink.mutate(
      { action: "remove", documentIds: [id] },
      { onSuccess: onUnlinked },
    );
  };

  return (
    <>
      {documents.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No documents are linked to this issue.
        </p>
      ) : (
        <ul aria-label="Linked documents" className="divide-y divide-line">
          {documents.map((document) => (
            <LinkedDocument
              key={document.id}
              document={document}
              busy={unlink.isPending}
              onUnlink={canChange ? handleUnlink : undefined}
            />
          ))}
        </ul>
      )}
      <LinkProblem error={unlink.error} conflictText={conflictText} />
    </>
  );
}
