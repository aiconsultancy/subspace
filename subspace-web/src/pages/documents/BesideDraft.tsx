import { useLayoutEffect, useRef } from "react";

import { BesideText } from "./BesideText.tsx";
import { useDocumentComments } from "./comments/use-document-comments.ts";
import { SideColumn } from "./SideColumn.tsx";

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
  const comments = useDocumentComments(document, false, !hidden);
  const editor = useRef<HTMLDivElement>(null);

  // On a phone the comments are under the editor, and a link may name one.
  useLayoutEffect(() => {
    if (editor.current && "scrollIntoView" in editor.current)
      editor.current.scrollIntoView();
  }, []);

  return (
    <BesideText
      sidebar
      side={<SideColumn document={document} comments={comments} />}
      // The editor hides itself, and gives the focus back when it shows.
      sideHidden={hidden || comments.hidden}
    >
      <div ref={editor}>{children}</div>
    </BesideText>
  );
}
