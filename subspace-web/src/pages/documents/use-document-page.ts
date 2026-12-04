import { useQueryClient } from "@tanstack/react-query";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { projectByKey } from "@/integrations/projects/directory.ts";
import { useProjectDirectory } from "@/integrations/projects/queries.ts";

import { useDocumentReads } from "./use-document-reads.ts";

import type { RequestedRevision } from "./document-view.ts";

/**
 * The issue document page's data and behaviour. It watches the issue's
 * project and re-reads in place when that issue changes (or after a
 * reconnection); an access change clears everything and reads again.
 */
export function useDocumentPage(
  reference: string,
  requested: RequestedRevision,
) {
  const queryClient = useQueryClient();
  const identity = useIdentity();
  const directory = useProjectDirectory();
  const reads = useDocumentReads(reference, requested);
  const issue = reads.issue.data;
  const queryKey = documentKeys.document(reference);

  useLiveRefresh(issue === undefined ? [] : [issue.projectKey], (change) => {
    if (change === null || change.issueId === issue?.id)
      void queryClient.invalidateQueries({ queryKey });
  });

  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey });
  });

  const found =
    issue === undefined
      ? undefined
      : projectByKey(directory.data ?? [], issue.projectKey);

  const project = found?.archived === false ? found : undefined;

  return {
    ...reads,
    project,
    readOnly:
      project !== undefined &&
      accessFor(identity, project.initiativeId)?.canEditWork === false,
    handleRetry: () => {
      void queryClient.refetchQueries({ queryKey });
    },
  };
}

export type DocumentPageState = ReturnType<typeof useDocumentPage>;
