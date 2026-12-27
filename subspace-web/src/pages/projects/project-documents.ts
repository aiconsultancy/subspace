/** How the project document page describes its document and revisions. */
import { documentCaption } from "@/components/content/index.ts";
import { authorName } from "@/pages/documents/document-view.ts";

import type {
  ProjectDocumentSummary,
  ProjectRevision,
} from "@/integrations/documents/types.ts";

type Captioned = Pick<
  ProjectDocumentSummary,
  "documentType" | "revisionNumber"
>;

/** The document page's description: "Platform API · Architecture · Revision 3". */
export function projectDocumentDescription(
  projectName: string,
  document: Captioned,
) {
  return `${projectName} · ${documentCaption({
    typeName: document.documentType?.name ?? null,
    revision: document.revisionNumber,
  })}`;
}

/** Who saved a revision. The oldest revisions have no recorded author. */
export function savedByName(savedBy: ProjectRevision["savedBy"]) {
  return savedBy === null ? "Author unavailable" : authorName(savedBy);
}
