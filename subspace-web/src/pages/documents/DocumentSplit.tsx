import { panelClass } from "@/components/patterns/classes.ts";
import { Markdown } from "@/components/content/index.ts";

import { BesideText } from "./BesideText.tsx";
import { DocumentTitle } from "./components/DocumentTitle.tsx";
import { OlderRevisionNotice } from "./components/OlderRevisionNotice.tsx";
import { ReviewPanel } from "./components/ReviewPanel.tsx";
import { RevisionsAside } from "./components/RevisionsAside.tsx";
import { shownRevision } from "./document-view.ts";

import type { IssueDocument } from "@/integrations/documents/types.ts";
import type { DocumentPageState } from "./use-document-page.ts";

export interface DocumentSplitProps {
  readonly reference: string;
  readonly document: IssueDocument;
  readonly page: DocumentPageState;
}

/** The revision on screen beside the list of revisions. */
export function DocumentSplit({
  reference,
  document,
  page,
}: DocumentSplitProps) {
  const shown = shownRevision(
    document,
    page.older === null ? undefined : page.selected,
    page.entries,
  );

  const issue = page.visibleIssue;
  const content = shown.content.trim();

  return (
    <BesideText
      side={
        <RevisionsAside
          reference={reference}
          shown={shown.number}
          latest={document.revision}
          revisions={page.revisions}
          issue={issue}
        />
      }
    >
      <DocumentTitle document={document} shown={shown} issue={issue} />
      {shown.number === document.revision ? null : (
        <OlderRevisionNotice
          reference={reference}
          shown={shown.number}
          latest={document.revision}
        />
      )}
      <ReviewPanel
        shown={shown.number}
        review={page.review}
        approvals={page.approvals}
        history={page.history}
        projectKey={issue?.projectKey ?? null}
      />
      <article
        aria-label={shown.title}
        className={`document-prose ${panelClass}`}
      >
        {content === "" ? (
          <p className="text-muted-foreground">
            Revision {shown.number} is empty.
          </p>
        ) : (
          <Markdown source={shown.content} />
        )}
      </article>
    </BesideText>
  );
}
