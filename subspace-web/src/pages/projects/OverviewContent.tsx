import { Markdown } from "@/components/content/index.ts";
import { ReadOnlyNotice } from "@/components/patterns/ReadOnlyNotice.tsx";

import { DocumentsPanel } from "./components/DocumentsPanel.tsx";
import { PropertiesAside } from "./components/PropertiesAside.tsx";
import { StatusSteps } from "./components/StatusSteps.tsx";
import { TimelinePanel } from "./components/TimelinePanel.tsx";
import { TrackersPanel } from "./components/TrackersPanel.tsx";
import { projectByline } from "./project-status.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { useProjectOverview } from "./use-project-overview.ts";

export interface OverviewContentProps {
  readonly project: Project;
  readonly overview: ReturnType<typeof useProjectOverview>;
}

/** The overview once its project has loaded; each section shows its own state. */
export function OverviewContent({ project, overview }: OverviewContentProps) {
  const byline = projectByline(
    project.leadName,
    project.startDate,
    project.targetDate,
  );

  const description = project.description?.trim() ?? "";
  const { progress, latest } = overview;

  return (
    <>
      {overview.readOnly ? <ReadOnlyNotice initiative={project.name} /> : null}
      <div className="grid items-start gap-6 min-[981px]:grid-cols-[minmax(0,1fr)_300px]">
        <div className="min-w-0">
          <h2 className="text-[26px] leading-tight font-semibold text-strong">
            {project.name}
          </h2>
          {byline === "" ? null : (
            <p className="mt-1 text-[13px] text-muted-foreground">{byline}</p>
          )}
          <div className="mt-4">
            <StatusSteps status={project.status} />
          </div>
          {description === "" ? null : (
            <section
              aria-label="Description"
              className="mb-4 rounded-lg border border-line bg-background p-4 sm:p-6"
            >
              <Markdown source={description} />
            </section>
          )}
          <TimelinePanel
            project={project}
            milestones={overview.milestones.data}
            failed={
              overview.milestones.data === undefined &&
              overview.milestones.isError
            }
          />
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
              overview.documents.data === undefined &&
              overview.documents.isError
            }
            onRetry={() => {
              void overview.documents.refetch();
            }}
          />
        </div>
        <PropertiesAside
          project={project}
          initiativeName={overview.initiativeName}
          progress={progress.data ?? (progress.isError ? null : undefined)}
          latest={{
            update: latest.data,
            failed: latest.data === undefined && latest.isError,
          }}
        />
      </div>
    </>
  );
}
