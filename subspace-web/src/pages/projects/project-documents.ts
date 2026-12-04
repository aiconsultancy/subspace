/** How the overview names a project document on its tile and in the viewer. */
import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

type Captioned = Pick<
  ProjectDocumentSummary,
  "documentType" | "revisionNumber"
>;

/** "Architecture · Revision 3", or "Revision 1" without a type. */
export function documentCaption(document: Captioned) {
  const revision = `Revision ${document.revisionNumber}`;

  return document.documentType === null
    ? revision
    : `${document.documentType.name} · ${revision}`;
}

/** The thumbnail's label: the document type's name, or "Doc". */
export function documentLabel(document: ProjectDocumentSummary) {
  return document.documentType?.name ?? "Doc";
}

/** The document page's description: "Platform API · Architecture · Revision 3". */
export function projectDocumentDescription(
  projectName: string,
  document: Captioned,
) {
  return `${projectName} · ${documentCaption(document)}`;
}
