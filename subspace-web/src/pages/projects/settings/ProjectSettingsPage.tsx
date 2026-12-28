import { getRouteApi } from "@tanstack/react-router";

import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { useProject } from "@/integrations/projects/queries.ts";
import { ProjectPageHeader } from "@/pages/projects/ProjectPageHeader.tsx";
import { useHubProject } from "@/pages/projects/use-hub-project.ts";
import { useProjectRefresh } from "@/pages/projects/use-project-refresh.ts";

import { SettingsContent } from "./SettingsContent.tsx";

const route = getRouteApi("/_shell/projects/$projectKey/settings");

export function ProjectSettingsPage() {
  const key = route.useParams().projectKey.trim().toUpperCase();
  const query = useProject(key);
  const project = unlessGone(query.data, query.error);
  const hub = useHubProject(key, query);
  const retry = useProjectRefresh(key, project?.archived === false);

  const header = (
    <ProjectPageHeader
      project={hub}
      current="Settings"
      title="Project settings"
      description={project ? `${project.key} · ${project.name}` : key}
      width="narrow"
    />
  );

  if (!project)
    return (
      <>
        {header}
        {query.error ? (
          <ProblemState
            error={toApiError(query.error)}
            what="project"
            onRetry={retry}
          />
        ) : (
          <Skeleton
            label="Loading project settings"
            variant="block"
            height={320}
          />
        )}
      </>
    );

  return (
    <>
      {header}
      <RefreshNotice failed={query.isRefetchError} />
      <SettingsContent project={project} />
    </>
  );
}
