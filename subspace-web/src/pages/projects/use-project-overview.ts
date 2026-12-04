import { useProjectDocuments } from "@/integrations/documents/queries.ts";
import { accessFor } from "@/integrations/identity/identity.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { useTrackers } from "@/integrations/issues/queries.ts";
import { useMilestones } from "@/integrations/milestones/queries.ts";
import { useLatestUpdate } from "@/integrations/project-updates/queries.ts";
import { useProgress, useProject } from "@/integrations/projects/queries.ts";

import { useProjectRefresh } from "./use-project-refresh.ts";

/**
 * Everything a project's overview reads, all at once: the project, its
 * milestones, documents, latest update, trackers and issue counts, and
 * initiative names. While the project is live, a change in it re-reads
 * everything in place; an access change clears and re-reads.
 */
export function useProjectOverview(projectKey: string) {
  const identity = useIdentity();
  const project = useProject(projectKey);
  const milestones = useMilestones(projectKey);
  const documents = useProjectDocuments(projectKey);
  const latest = useLatestUpdate(projectKey);
  const trackers = useTrackers(projectKey, true);
  const progress = useProgress(projectKey);
  const initiatives = useInitiatives();

  const handleRetry = useProjectRefresh(
    projectKey,
    project.data !== undefined && !project.data.archived,
  );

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
    handleRetry,
  };
}
