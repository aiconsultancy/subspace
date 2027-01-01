import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";

import { invalidateProjectEvidence } from "./invalidation.ts";

/** Watches only the displayed project, including changes to its external groups. */
export function useLiveProjectEvidence(project: string | null) {
  const { live, queryClient } = useServices();

  useLiveRefresh(project === null ? [] : [project], () => {
    if (project !== null) invalidateProjectEvidence(queryClient, project);
  });

  useEffect(() => {
    if (project === null) return;

    return live.subscribe((event) => {
      if (
        // A read of everything begins at page one too.
        (event.type === "ready" && event.reconnected) ||
        (event.type === "projectEvidenceChanged" &&
          event.projectKey.toUpperCase() === project.toUpperCase())
      )
        invalidateProjectEvidence(queryClient, project);
    });
  }, [live, project, queryClient]);
}
