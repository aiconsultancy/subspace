import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Link, getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { OverviewContent } from "./OverviewContent.tsx";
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
  const project = overview.project.data;

  useTabTitle("/_shell/projects/$projectKey/", title, project?.name ?? key);

  if (project === undefined)
    return (
      <>
        <PageHeader title={key} />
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
      <PageHeader
        title={project.name}
        description={
          overview.initiativeName === undefined
            ? project.key
            : `${overview.initiativeName} initiative · ${project.key}`
        }
        actions={
          <Button asChild size="sm" variant="outline">
            <Link to="/issues" search={{ project: project.key }}>
              View issues
            </Link>
          </Button>
        }
      />
      <RefreshNotice failed={overview.project.isRefetchError} />
      <OverviewContent project={project} overview={overview} />
    </>
  );
}
