import { useServices } from "@/app/services-context.ts";
import { fleetDirectoryQuery } from "@/integrations/fleets/queries.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import {
  useInitiative,
  useInitiatives,
} from "@/integrations/initiatives/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { useProjectRows } from "./use-project-rows.ts";
import { useTabTitle } from "./use-tab-title.ts";

export type InitiativeRoute = "/_shell/projects/" | "/_shell/initiatives/$id";

/**
 * Everything the initiative page reads: the readable initiatives (for this
 * one, its ancestors' and children's names), the project directory, this
 * initiative's direct projects and their progress. A reconnection refreshes
 * initiative settings, repositories and daily updates in place.
 */
export function useInitiativePage(
  initiativeId: string,
  routeId: InitiativeRoute,
  tabTitle: string,
) {
  const { api, queryClient } = useServices();
  const directory = useProjectDirectory();
  const detail = useInitiative(initiativeId);

  const unavailable =
    isApiError(detail.error, "notFound") ||
    isApiError(detail.error, "forbidden");

  const initiative = unavailable ? undefined : detail.data;

  const archived =
    initiative?.archived === true || initiative?.ancestorArchived === true;

  // Keep the hierarchy mounted when this branch is archived or restored.
  const initiatives = useInitiatives({ includeArchived: true });

  const list = (initiatives.data ?? []).filter(
    (item) => archived || (!item.archived && !item.ancestorArchived),
  );

  const projects = (directory.data ?? []).filter(
    (project) =>
      !unavailable &&
      project.initiativeId === initiativeId &&
      !project.archived,
  );

  const rowProgress = useProjectRows(projects, () => {
    void queryClient.invalidateQueries({ queryKey: projectKeys.directory });
    void queryClient.invalidateQueries({
      queryKey: fleetDirectoryQuery(api).queryKey,
    });
    void queryClient.invalidateQueries({
      queryKey: initiativeKeys.all,
    });
  });

  useTabTitle(routeId, tabTitle, initiative?.name ?? "Projects");

  return {
    initiative,
    initiatives: list,
    directory,
    hierarchy: initiatives,
    projects,
    rowProgress,
    unavailable,
    detailError: initiative === undefined ? detail.error : null,
    refreshFailed:
      detail.isRefetchError ||
      directory.isRefetchError ||
      initiatives.isRefetchError,
    retryDetail: detail.refetch,
    nameOf: (id: string) => list.find((item) => item.id === id)?.name,
  };
}
