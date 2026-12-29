import { DocumentReview } from "@/pages/documents/reviews/DocumentReview.tsx";
import { Markdown } from "@/components/content/index.ts";
import { BesideText } from "@/pages/documents/BesideText.tsx";
import { SideColumn } from "@/pages/documents/SideColumn.tsx";
import { CommentedText } from "@/pages/documents/comments/CommentedText.tsx";
import { useDocumentComments } from "@/pages/documents/comments/use-document-comments.ts";

import { ProjectDocumentText } from "./ProjectDocumentText.tsx";

import type { ReactNode } from "react";
import type { ProjectDocument } from "@/integrations/documents/types.ts";

export interface DocumentColumnsProps {
  readonly document: ProjectDocument;
  /** The revision to read. */
  readonly shown: Pick<ProjectDocument, "content" | "title">;
  /** Whether that is the latest, whose text has marks and takes comments. */
  readonly latest: boolean;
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
  latest,
  children,
  below,
  revisions,
}: DocumentColumnsProps) {
  const comments = useDocumentComments(document, latest);

  return (
    <BesideText
      sidebar
      sideHidden={comments.hidden}
      side={
        <SideColumn
          document={document}
          comments={comments}
          revisions={revisions}
        />
      }
    >
      {children}
      {latest ? (
        <DocumentReview
          key={JSON.stringify([
            document.id,
            document.home?.kind,
            document.home?.id,
          ])}
          document={document}
        />
      ) : null}
      <ProjectDocumentText
        title={shown.title}
        empty={shown.content.trim() === ""}
      >
        {comments.rendered ? (
          <CommentedText rendered={comments.rendered} comments={comments} />
        ) : (
          <Markdown source={shown.content} />
        )}
      </ProjectDocumentText>
      {below}
    </BesideText>
  );
}
