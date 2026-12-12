import { DocumentsPanel } from "./components/DocumentsPanel.tsx";
import { ProjectAttachmentsPanel } from "./components/ProjectAttachmentsPanel.tsx";
import { ProjectRepositories } from "./components/ProjectRepositories.tsx";
import { TrackersPanel } from "./components/TrackersPanel.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { useProjectOverview } from "./use-project-overview.ts";

/** Project resources and the work tracked against them. */
export function ProjectWorkPanels({
  project,
  overview,
}: {
  readonly project: Project;
  readonly overview: ReturnType<typeof useProjectOverview>;
}) {
  return (
    <>
      {project.initiativeId && overview.hasInitiativeRepositories ? (
        <ProjectRepositories
          initiativeId={project.initiativeId}
          projectKey={project.key}
          editable={overview.canManageRepositories}
        />
      ) : null}
      <TrackersPanel
        projectName={project.name}
        trackers={overview.trackers.data}
        failed={
          overview.trackers.data === undefined && overview.trackers.isError
        }
      />
      <DocumentsPanel
        projectKey={project.key}
        documents={overview.documents.data}
        failed={
          overview.documents.data === undefined && overview.documents.isError
        }
        onRetry={() => {
          void overview.documents.refetch();
        }}
      />
      <ProjectAttachmentsPanel
        projectKey={project.key}
        canEdit={!overview.readOnly && !project.archived}
      />
    </>
  );
}
