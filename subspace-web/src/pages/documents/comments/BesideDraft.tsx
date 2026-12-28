import { BesideText } from "./BesideText.tsx";
import { SideColumn } from "./SideColumn.tsx";
import { useDocumentComments } from "./use-document-comments.ts";

import type { ReactNode } from "react";
import type { ProjectDocument } from "@/integrations/documents/types.ts";

interface BesideDraftProps {
  readonly document: ProjectDocument;
  /** Shows nothing of the document. */
  readonly hidden: boolean;
  /** The editor. */
  readonly children: ReactNode;
}

/**
 * A draft with the comments and details of its document beside it. The
 * comments are about the published text, so the draft has no marks.
 */
export function BesideDraft({ document, hidden, children }: BesideDraftProps) {
  const comments = useDocumentComments(document, false);

  return (
    <BesideText
      side={
        // The editor hides itself, and gives the focus back when it shows.
        <div hidden={hidden} className="contents">
          <SideColumn document={document} comments={comments} />
        </div>
      }
    >
      {children}
    </BesideText>
  );
}
