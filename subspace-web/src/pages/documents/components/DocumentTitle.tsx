import { Link } from "@tanstack/react-router";

import { formatDate } from "@/lib/format/dates.ts";
import { textLinkClass } from "@/pages/projects/components/panel.ts";

import {
  authorName,
  documentKindLabel,
  revisionLine,
} from "@/pages/documents/document-view.ts";

import type {
  DocumentIssue,
  IssueDocument,
} from "@/integrations/documents/types.ts";
import type { ShownRevision } from "@/pages/documents/document-view.ts";

export interface DocumentTitleProps {
  readonly reference: string;
  readonly document: IssueDocument;
  readonly shown: ShownRevision;
  /** The document's issue, when this reader can open it. */
  readonly issue: DocumentIssue | undefined;
}

/** The revision's title with the document's kind, and who wrote it when. */
export function DocumentTitle({
  reference,
  document,
  shown,
  issue,
}: DocumentTitleProps) {
  const byline = [
    revisionLine(reference, shown.number, document.revision),
    `by ${authorName(shown.author)}, ${formatDate(shown.createdAt)}`,
  ].join(" · ");

  return (
    <div>
      <h2 className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[26px] leading-tight font-semibold text-strong">
        <span>{shown.title}</span>{" "}
        <span className="rounded-md border border-line bg-accent px-1.5 py-0.5 text-[11px] font-medium text-accent-foreground">
          {documentKindLabel(document.type, document.subtype)}
        </span>
      </h2>
      <p className="mt-1 text-[13px] text-muted-foreground">
        {byline}
        {issue === undefined ? null : (
          <>
            {" · on "}
            <Link
              to="/issues/$issueKey"
              params={{ issueKey: issue.identifier }}
              className={textLinkClass}
            >
              {issue.identifier}
            </Link>
          </>
        )}
      </p>
    </div>
  );
}
