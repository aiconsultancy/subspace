import { useQueryClient } from "@tanstack/react-query";

import { useProjectDocuments } from "@/integrations/documents/queries.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { useMilestones } from "@/integrations/milestones/queries.ts";
import { useLatestUpdate } from "@/integrations/project-updates/queries.ts";
import { projectPageKeys } from "@/integrations/projects/project-keys.ts";
import {
  useProgress,
  useProject,
  useTrackers,
} from "@/integrations/projects/project-queries.ts";

/**
 * Everything a project's overview reads, all at once: the project, its
 * milestones, documents, latest update, trackers and issue counts, and
 * initiative names. While the project is live, a change in it re-reads
 * everything in place; an access change clears and re-reads.
 */
export function useProjectOverview(projectKey: string) {
  const queryClient = useQueryClient();
  const identity = useIdentity();
  const project = useProject(projectKey);
  const milestones = useMilestones(projectKey);
  const documents = useProjectDocuments(projectKey);
  const latest = useLatestUpdate(projectKey);
  const trackers = useTrackers(projectKey);
  const progress = useProgress(projectKey);
  const initiatives = useInitiatives();

  const live = project.data !== undefined && !project.data.archived;

  useLiveRefresh(live ? [projectKey] : [], () => {
    void queryClient.invalidateQueries({
      queryKey: projectPageKeys.project(projectKey),
    });
  });

  useOnAccessChange(() => {
    void queryClient.resetQueries({
      queryKey: projectPageKeys.project(projectKey),
    });
  });

  const initiativeId = project.data?.initiativeId ?? null;

  const initiativeName = initiatives.data?.find(
    (initiative) => initiative.id === initiativeId,
  )?.name;

  return {
    project,
    milestones,
    documents,
    latest,
    trackers,
    progress,
    initiativeName,
    readOnly: accessFor(identity, initiativeId)?.canEditWork === false,
    handleRetry: () => {
      void queryClient.refetchQueries({
        queryKey: projectPageKeys.project(projectKey),
      });
    },
  };
}
