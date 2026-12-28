import { Panel } from "@/components/patterns/Panel.tsx";
import { FollowDocument } from "@/pages/documents/comments/FollowDocument.tsx";
import { DocumentHomeLink } from "@/pages/documents/components/DocumentHomeLink.tsx";

import { DocumentUses } from "./DocumentUses.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface DocumentDetailsProps {
  readonly document: Pick<ProjectDocument, "home" | "id" | "subscription">;
}

/** Where a document lives, what links to it, and whether the person follows it. */
export function DocumentDetails({ document }: DocumentDetailsProps) {
  const { home, id } = document;

  return (
    <Panel title="Details" headingLevel={2}>
      <dl className="grid grid-cols-[64px_minmax(0,1fr)] gap-x-3 text-[13px]">
        <dt className="text-muted-foreground">Home</dt>
        <dd className="wrap-anywhere">
          <DocumentHomeLink home={home} />
        </dd>
      </dl>
      {home === null ? null : (
        <p className="text-xs text-muted-foreground">
          The home decides who can read and edit this document.
        </p>
      )}
      <DocumentUses documentId={id} />
      <FollowDocument document={document} />
    </Panel>
  );
}
