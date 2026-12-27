import { useEffect } from "react";

import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { useServices } from "@/app/services-context.ts";

import type { QueryKey } from "@tanstack/react-query";

/**
 * Refreshes the reads under `queryKey` when an issue, a decision or a
 * document changes and after a reconnection. Pass a constant key: a new array
 * subscribes again.
 */
export function useActivityRefresh(queryKey: QueryKey) {
  const { live, queryClient } = useServices();

  useEffect(
    () =>
      live.subscribe((event) => {
        if (
          event.type === "issueChanged" ||
          event.type === "decisionChanged" ||
          event.type === "documentChanged" ||
          (event.type === "ready" && event.reconnected)
        )
          void queryClient.invalidateQueries(
            { queryKey },
            { cancelRefetch: false },
          );
      }),
    [live, queryClient, queryKey],
  );
}

/** For pages that span all projects; the shared stream runs its normal scope and size checks. */
export function useWatchAllProjects() {
  const { live } = useServices();
  const { data: projects } = useProjectDirectory();

  useEffect(
    () => live.watch(projects?.map((project) => project.key) ?? []),
    [live, projects],
  );
}
