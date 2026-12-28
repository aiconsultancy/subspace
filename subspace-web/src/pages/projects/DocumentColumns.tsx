import { DocumentDetails } from "./DocumentDetails.tsx";
import { ProjectDocumentText } from "./ProjectDocumentText.tsx";

import type { ReactNode } from "react";
import type { ProjectDocument } from "@/integrations/documents/types.ts";

export interface DocumentColumnsProps {
  readonly document: ProjectDocument;
  /** The revision to read. */
  readonly shown: Pick<ProjectDocument, "content" | "title">;
  /** What stands above the text. */
  readonly children: ReactNode;
  /** What stands below the text. */
  readonly below?: ReactNode;
  readonly revisions?: ReactNode;
}

/** A document's text with its details and revisions beside it, or under it on a phone. */
export function DocumentColumns({
  document,
  shown,
  children,
  below,
  revisions,
}: DocumentColumnsProps) {
  return (
    <div className="grid items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
      <div className="flex min-w-0 flex-col gap-4">
        {children}
        <ProjectDocumentText title={shown.title} content={shown.content} />
        {below}
      </div>
      <div className="flex min-w-0 flex-col gap-4 self-stretch">
        <DocumentDetails document={document} />
        {revisions}
      </div>
    </div>
  );
}
