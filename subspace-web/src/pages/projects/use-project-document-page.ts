import { useQueryClient } from "@tanstack/react-query";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { useProjectDocument } from "@/integrations/documents/queries.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";

/**
 * A project document and the project it belongs to. The project's name
 * and access come from the person's directory of live projects; an
 * archived or unknown project shows by its key only. Project documents do
 * not change on the live stream, so only an access change re-reads.
 */
export function useProjectDocumentPage(projectKey: string, documentId: string) {
  const queryClient = useQueryClient();
  const identity = useIdentity();
  const document = useProjectDocument(projectKey, documentId);
  // Gone after a 403 or 404, even when an older copy is cached.
  const record = unlessGone(document.data, document.error);
  const directory = useProjectDirectory();

  const found = projectByKey(directory.data ?? [], projectKey);
  const project = found?.archived === false ? found : undefined;

  const readOnly =
    project !== undefined &&
    accessFor(identity, project.initiativeId)?.canEditWork === false;

  const queryKey = documentKeys.projectDocument(projectKey, documentId);

  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey });
  });

  return {
    document,
    /** The document to show: undefined while it loads or once it is gone. */
    record,
    project,
    readOnly,
    handleRetry: () => {
      void queryClient.refetchQueries({ queryKey });
    },
  };
}
