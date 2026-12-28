import { useLayoutEffect, useRef } from "react";

import { BesideText } from "@/pages/documents/BesideText.tsx";
import { SideColumn } from "@/pages/documents/SideColumn.tsx";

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
  const editor = useRef<HTMLDivElement>(null);

  // The comments can reach far below the editor, and a link may name one.
  useLayoutEffect(() => {
    if (editor.current && "scrollIntoView" in editor.current)
      editor.current.scrollIntoView();
  }, []);

  return (
    <BesideText
      side={
        // The editor hides itself, and gives the focus back when it shows.
        <div hidden={hidden} className="contents">
          <SideColumn document={document} comments={comments} />
        </div>
      }
    >
      <div ref={editor}>{children}</div>
    </BesideText>
  );
}
