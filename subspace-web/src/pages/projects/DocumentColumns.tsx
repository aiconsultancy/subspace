import { BesideText } from "@/pages/documents/comments/BesideText.tsx";
import { CommentedText } from "@/pages/documents/comments/CommentedText.tsx";
import { SideColumn } from "@/pages/documents/comments/SideColumn.tsx";
import { useDocumentComments } from "@/pages/documents/comments/use-document-comments.ts";

import { ProjectDocumentText } from "./ProjectDocumentText.tsx";

import type { ReactNode } from "react";
import type { ProjectDocument } from "@/integrations/documents/types.ts";

export interface DocumentColumnsProps {
  readonly document: ProjectDocument;
  /** The revision to read: the document itself for the latest. */
  readonly shown: Pick<ProjectDocument, "content" | "title">;
  /** What stands above the text. */
  readonly children: ReactNode;
  /** What stands below the text. */
  readonly below?: ReactNode;
  readonly revisions?: ReactNode;
}

/** A document's text with its comments or details beside it, or under it on a phone. */
export function DocumentColumns({
  document,
  shown,
  children,
  below,
  revisions,
}: DocumentColumnsProps) {
  const comments = useDocumentComments(document, shown === document);

  return (
    <BesideText
      side={
        <SideColumn
          document={document}
          comments={comments}
          revisions={revisions}
        />
      }
    >
      {children}
      <ProjectDocumentText title={shown.title} content={shown.content}>
        {comments.rendered ? (
          <CommentedText rendered={comments.rendered} comments={comments} />
        ) : null}
      </ProjectDocumentText>
      {below}
    </BesideText>
  );
}
