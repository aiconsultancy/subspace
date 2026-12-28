import {
  canAddChildPage,
  canUnarchive,
} from "@/integrations/documents/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

/** What the person may do to a document as a page of its home's tree. */
export function useDocumentRights(document: ProjectDocument) {
  const identity = useIdentity();
  const { project } = useDocumentHome(document.home);

  return {
    mayAddChild: canAddChildPage(identity, document, project),
    mayUnarchive: canUnarchive(identity, document, project),
  };
}
