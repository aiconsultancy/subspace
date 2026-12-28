import { DecisionsPanel } from "./components/DecisionsPanel.tsx";
import { DocumentsPanel } from "./components/DocumentsPanel.tsx";
import { ProjectAttachmentsPanel } from "./components/ProjectAttachmentsPanel.tsx";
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
      <DecisionsPanel projectKey={project.key} query={overview.decisions} />
      <TrackersPanel projectName={project.name} query={overview.trackers} />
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
        canEdit={overview.canEditWork}
      />
    </>
  );
}
