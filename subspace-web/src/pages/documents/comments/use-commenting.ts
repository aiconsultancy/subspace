import { commentsReadOnly } from "@/integrations/documents/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useDocumentHome } from "@/pages/documents/use-document-home.ts";

import type { ProjectDocument } from "@/integrations/documents/types.ts";

/** What the person may do with the comments on a document. */
export function useCommenting(
  document: Pick<ProjectDocument, "archivedAt" | "home">,
) {
  const { home } = document;
  const identity = useIdentity();
  const { project } = useDocumentHome(home);

  return {
    userId: identity.me.userId,
    /** Whose people a comment can mention. */
    mentionable: home?.kind === "project" ? home.id : null,
    /** Why the person can't comment; null when they may. */
    readOnly: commentsReadOnly(identity, document, project),
  };
}
