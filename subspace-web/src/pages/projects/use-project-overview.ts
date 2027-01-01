import {
  accessForProject,
  canEditWorkIn,
} from "@/integrations/issues/access.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useInitiatives } from "@/integrations/initiatives/queries.ts";
import { useMilestones } from "@/integrations/milestones/queries.ts";
import { useLatestUpdate } from "@/integrations/project-updates/queries.ts";
import { useProgress, useProject } from "@/integrations/projects/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import { useHubProject } from "./use-hub-project.ts";
import { useProjectRefresh } from "./use-project-refresh.ts";
import { useProjectWork } from "./use-project-work.ts";

/**
 * Everything a project's overview reads, all at once: the project, its
 * milestones, documents, latest update, open decisions, trackers and issue
 * counts, and initiative names. While the project is live, a change in it
 * re-reads everything in place; an access change clears and re-reads.
 */
export function useProjectOverview(projectKey: string) {
  const identity = useIdentity();
  const project = useProject(projectKey);
  // Gone after a 403 or 404, even when an older copy is cached.
  const record = unlessGone(project.data, project.error);
  const milestones = useMilestones(projectKey);
  const latest = useLatestUpdate(projectKey);
  const work = useProjectWork(projectKey);
  const progress = useProgress(projectKey);
  const initiatives = useInitiatives();

  // The directory has the project before its record is there.
  const { project: listed } = useHubProject(project);

  const handleRetry = useProjectRefresh(
    projectKey,
    listed !== undefined && !listed.archived,
  );

  const initiativeId = record?.initiativeId ?? null;

  const initiative = initiatives.data?.find((item) => item.id === initiativeId);

  return {
    project,
    /** The project to show: undefined while it loads or once it is gone. */
    record,
    ...work,
    milestones,
    latest,
    progress,
    initiativeName: initiative?.name,
    readOnly:
      record !== undefined &&
      accessForProject(identity, record)?.canEditWork === false,
    /** Whether the person is known to have edit rights on this project, and it is active. */
    canEditWork: canEditWorkIn(identity, record),
    handleRetry,
  };
}
