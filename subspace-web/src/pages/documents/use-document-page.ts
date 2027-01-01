import { useQueryClient } from "@tanstack/react-query";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { accessForProject } from "@/integrations/issues/access.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
} from "@/integrations/live/hooks.ts";
import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";

import { useDocumentReads } from "./use-document-reads.ts";
import { useKeptRecord } from "./use-kept-record.ts";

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
  const issue = reads.visibleIssue;
  const issueId = reads.record?.issueId;

  // The document's own reads, and its issue (read through the issue's key).
  const queryKeys = [
    documentKeys.document(reference),
    ...(issueId === undefined ? [] : [issueKeys.detail(issueId)]),
  ];

  useLiveRefresh(issue === undefined ? [] : [issue.projectKey], (change) => {
    // The issue itself is refreshed for every page.
    if (change === null || change.issueId === issue?.id)
      void queryClient.invalidateQueries({
        queryKey: documentKeys.document(reference),
      });
  });

  useOnAccessChange(() => {
    for (const queryKey of queryKeys)
      void queryClient.resetQueries({ queryKey });
  });

  useOnDecisionChange(() => {
    void queryClient.invalidateQueries({
      queryKey: documentKeys.approvalEvidence(reference),
    });
  });

  const found =
    issue === undefined
      ? undefined
      : projectByKey(directory.data ?? [], issue.projectKey);

  const project = found?.archived === false ? found : undefined;

  return {
    ...reads,
    /** The document that an editor is open for, also while it is read again. */
    kept: useKeptRecord(reference, reads.record, reads.document.error),
    project,
    readOnly:
      project !== undefined &&
      accessForProject(identity, project)?.canEditWork === false,
    handleRetry: () => {
      for (const queryKey of queryKeys)
        void queryClient.refetchQueries({ queryKey });
    },
  };
}

export type DocumentPageState = ReturnType<typeof useDocumentPage>;
