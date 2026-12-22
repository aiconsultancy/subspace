import { panelClass } from "@/components/patterns/classes.ts";
import { Markdown } from "@/components/content/index.ts";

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
    <div className="grid items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">
        <DocumentTitle
          reference={reference}
          document={document}
          shown={shown}
          issue={issue}
        />
        {shown.number === document.revision ? null : (
          <OlderRevisionNotice
            reference={reference}
            shown={shown.number}
            latest={document.revision}
          />
        )}
        <ReviewPanel
          reference={reference}
          shown={shown.number}
          latest={document.revision}
          review={page.review}
          approvals={page.approvals}
          history={page.history}
          projectKey={issue?.projectKey ?? null}
        />
        <article aria-label={shown.title} className={panelClass}>
          {content === "" ? (
            <p className="text-muted-foreground">
              Revision {shown.number} is empty.
            </p>
          ) : (
            <Markdown source={shown.content} />
          )}
        </article>
      </div>
      <RevisionsAside
        reference={reference}
        shown={shown.number}
        latest={document.revision}
        revisions={page.revisions}
        issue={issue}
      />
    </div>
  );
}
