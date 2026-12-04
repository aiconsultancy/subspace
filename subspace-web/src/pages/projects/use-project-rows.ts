import { useQueryClient } from "@tanstack/react-query";

import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { projectPageKeys } from "@/integrations/projects/project-keys.ts";
import { useProgressFor } from "@/integrations/projects/project-queries.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { RowProgress } from "./components/IssuesCell.tsx";

function isProgressKey(queryKey: readonly unknown[]) {
  return queryKey[0] === "project" && queryKey[2] === "progress";
}

/**
 * Issue progress for the projects a table lists, in one parallel round.
 * A change to a listed project re-reads its counts in place; a
 * reconnection re-reads them all; an access change clears and re-reads.
 * `onReconnect` lets the page refresh its other reads at the same time.
 */
export function useProjectRows(
  projects: readonly Project[],
  onReconnect?: () => void,
) {
  const queryClient = useQueryClient();
  const keys = projects.map((project) => project.key);
  const results = useProgressFor(keys);

  useLiveRefresh(keys, (change) => {
    if (change === null) {
      void queryClient.invalidateQueries({
        predicate: (query) => isProgressKey(query.queryKey),
      });
      onReconnect?.();

      return;
    }

    void queryClient.invalidateQueries({
      queryKey: projectPageKeys.progress(change.projectKey),
    });
  });

  useOnAccessChange(() => {
    void queryClient.resetQueries({
      predicate: (query) => isProgressKey(query.queryKey),
    });
  });

  return (projectKey: string): RowProgress => {
    const result = results[keys.indexOf(projectKey)];

    if (result?.data !== undefined)
      return { state: "loaded", progress: result.data };

    return result?.isError === true
      ? { state: "failed" }
      : { state: "loading" };
  };
}
