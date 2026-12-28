import { Breadcrumbs } from "@/components/patterns/Breadcrumbs.tsx";
import { Callout } from "@/components/patterns/Callout.tsx";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

import { DocumentRevisionBody } from "./DocumentRevisionBody.tsx";

import type { IssueDocument } from "@/integrations/documents/types.ts";
import type { RequestedRevision } from "./document-view.ts";
import type { DocumentPageState } from "./use-document-page.ts";

export interface DocumentContentProps {
  readonly reference: string;
  readonly requested: RequestedRevision;
  readonly document: IssueDocument;
  readonly page: DocumentPageState;
}

/** A loaded document: its trail and notices, then the revision on screen. */
export function DocumentContent({
  reference,
  requested,
  document,
  page,
}: DocumentContentProps) {
  const issue = page.visibleIssue;

  return (
    <>
      <Breadcrumbs
        items={[
          { label: "Issues", to: "/issues" },
          ...(issue === undefined
            ? []
            : [{ label: issue.identifier, to: `/issues/${issue.identifier}` }]),
          { label: document.reference },
        ]}
      />
      {page.readOnly && page.project ? (
        <ReadOnlyNotice initiative={page.project.name} />
      ) : null}
      {document.archived ? (
        <Callout tone="info" className="mb-4">
          This document is archived. Its revisions can still be read.
        </Callout>
      ) : null}
      <DocumentRevisionBody
        reference={reference}
        requested={requested}
        document={document}
        page={page}
      />
    </>
  );
}
