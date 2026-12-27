import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { getRouteApi } from "@tanstack/react-router";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { OverviewContent } from "./OverviewContent.tsx";
import { ProjectPageHeader } from "./ProjectPageHeader.tsx";
import { useHubProject } from "./use-hub-project.ts";
import { useProjectOverview } from "./use-project-overview.ts";
import { useTabTitle } from "./use-tab-title.ts";

const route = getRouteApi("/_shell/projects/$projectKey/");

/**
 * `/projects/<key>`: a project's status, timeline, trackers, documents,
 * properties and latest update. Read only for everyone; viewers are told
 * what they can do.
 */
export function ProjectOverviewPage() {
  const key = route.useParams().projectKey.trim().toUpperCase();
  const { title } = route.useLoaderData();
  const overview = useProjectOverview(key);
  const project = overview.record;
  const hub = useHubProject(key, overview.project);

  useTabTitle("/_shell/projects/$projectKey/", title, project?.name ?? key);

  if (project === undefined)
    return (
      <>
        <ProjectPageHeader
          project={hub}
          current="Overview"
          title={key}
          width="full"
        />
        {overview.project.error ? (
          <ProblemState
            error={toApiError(overview.project.error)}
            what="project"
            onRetry={overview.handleRetry}
          />
        ) : (
          <Skeleton variant="block" height={320} label="Loading the project" />
        )}
      </>
    );

  return (
    <>
      <ProjectPageHeader
        project={hub}
        current="Overview"
        title={project.name}
        width="full"
        description={
          overview.initiativeName === undefined
            ? project.key
            : `${overview.initiativeName} initiative · ${project.key}`
        }
      />
      <RefreshNotice failed={overview.project.isRefetchError} />
      <OverviewContent project={project} overview={overview} />
    </>
  );
}
