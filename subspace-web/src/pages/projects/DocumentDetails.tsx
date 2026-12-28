import { Panel } from "@/components/patterns/Panel.tsx";
import { DocumentHomeLink } from "@/pages/documents/components/DocumentHomeLink.tsx";

import { DocumentUses } from "./DocumentUses.tsx";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface DocumentDetailsProps {
  readonly document: Pick<ProjectDocument, "home" | "id">;
}

/** Where a document lives and what links to it. */
export function DocumentDetails({
  document: { home, id },
}: DocumentDetailsProps) {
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
    </Panel>
  );
}
