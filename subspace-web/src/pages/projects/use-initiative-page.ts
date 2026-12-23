import { useQueryClient } from "@tanstack/react-query";

import { initiativeDailyUpdatesKey } from "@/integrations/initiatives/page-keys.ts";
import {
  useInitiative,
  useInitiatives,
} from "@/integrations/initiatives/queries.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { isApiError } from "@/lib/api/errors.ts";

import { useProjectRows } from "./use-project-rows.ts";
import { useTabTitle } from "./use-tab-title.ts";

/**
 * Everything the initiative page reads: the readable initiatives (for this
 * one, its ancestors' and children's names), the project directory, this
 * initiative's direct projects and their progress. A reconnection also
 * refreshes the daily updates in place.
 */
export function useInitiativePage(initiativeId: string, tabTitle: string) {
  const queryClient = useQueryClient();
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
    void queryClient.invalidateQueries({
      queryKey: initiativeDailyUpdatesKey(initiativeId),
    });
  });

  useTabTitle("/_shell/projects/", tabTitle, initiative?.name ?? "Projects");

  // The hierarchy determines which ancestors and parent choices are readable.
  const loaded =
    initiative !== undefined &&
    directory.data !== undefined &&
    initiatives.data !== undefined;

  return {
    initiative,
    initiatives: list,
    allProjects: directory.data ?? [],
    projects,
    rowProgress,
    loaded,
    error: loaded
      ? null
      : (detail.error ?? directory.error ?? initiatives.error),
    refreshFailed:
      detail.isRefetchError ||
      directory.isRefetchError ||
      initiatives.isRefetchError,
    handleRetry: () => {
      void directory.refetch();
      void initiatives.refetch();
      void detail.refetch();
    },
    nameOf: (id: string) => list.find((item) => item.id === id)?.name,
  };
}
