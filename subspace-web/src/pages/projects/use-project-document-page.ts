import { useQueryClient } from "@tanstack/react-query";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { useProjectDocument } from "@/integrations/documents/queries.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { projectByKey } from "@/integrations/projects/directory.ts";
import { useProjectDirectory } from "@/integrations/projects/queries.ts";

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
    project,
    readOnly,
    handleRetry: () => {
      void queryClient.refetchQueries({ queryKey });
    },
  };
}
