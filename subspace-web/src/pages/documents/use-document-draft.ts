import { useEffect } from "react";

import { useDraftWrite } from "@/integrations/documents/mutations.ts";
import { draftDenied, useDraft } from "@/integrations/documents/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import type { DraftTarget } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

/**
 * A document's private draft and its writes, while the person may edit it as
 * far as the page knows. The API's answer to the draft's read settles that: a
 * refused write asks for the draft again.
 */
export function useDocumentDraft(
  project: Project | undefined,
  kind: DraftTarget["kind"],
  documentId: string,
  available: boolean,
) {
  const identity = useIdentity();
  const enabled = available && canEditWorkIn(identity, project);
  const path = { project: project?.key ?? "", kind, documentId };
  const query = useDraft(path, enabled);
  const write = useDraftWrite(path);

  const { error, reset } = write;
  const refused = draftDenied(error);

  // Once the page knows as well, a refused write has said its part. Editing
  // that is possible again starts with the draft's read, and then saves.
  useEffect(() => {
    if (refused && !enabled) reset();
  }, [refused, enabled, reset]);

  return { query, write, enabled, denied: draftDenied(query.error) };
}
