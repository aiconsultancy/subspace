import { useDraftWrite } from "@/integrations/documents/mutations.ts";
import { draftDenied, useDraft } from "@/integrations/documents/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { canEditWorkIn } from "@/integrations/issues/access.ts";

import type { DraftTarget } from "@/integrations/documents/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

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

  const denied = draftDenied(query.error) || draftDenied(write.error);

  return { query, write, enabled, denied };
}
