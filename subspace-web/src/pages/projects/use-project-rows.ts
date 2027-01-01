import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";

import {
  useLiveRefresh,
  useOnAccessChange,
  useRefreshReads,
} from "@/integrations/live/hooks.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { useProgressFor } from "@/integrations/projects/queries.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { RowProgress } from "./components/IssuesCell.tsx";

/**
 * Issue progress for the projects a table lists, in one parallel round.
 * A change to a listed project re-reads its counts in place; a
 * reconnection that lost events re-reads them all; an access change clears
 * and re-reads.
 */
export function useProjectRows(projects: readonly Project[]) {
  const queryClient = useQueryClient();

  const keys = useMemo(
    () => projects.map((project) => project.key),
    [projects],
  );

  const results = useProgressFor(keys);

  const byKey = new Map(
    keys.map((key, index) => [key, results[index]] as const),
  );

  const refreshReads = useRefreshReads();

  useLiveRefresh(keys, (change) => {
    refreshReads({
      queryKey: change
        ? projectKeys.progress(change.projectKey)
        : projectKeys.perProject,
    });
  });

  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: projectKeys.perProject });
  });

  return (projectKey: string): RowProgress => {
    const result = byKey.get(projectKey);

    if (result?.data !== undefined)
      return { state: "loaded", progress: result.data };

    return result?.isError === true
      ? { state: "failed" }
      : { state: "loading" };
  };
}
