/** How the project document page describes its document. */
import { documentCaption } from "@/components/content/index.ts";

import type { ProjectDocumentSummary } from "@/integrations/documents/types.ts";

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
