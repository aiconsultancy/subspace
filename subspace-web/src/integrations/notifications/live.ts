import { useEffect } from "react";

import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { useServices } from "@/app/services-context.ts";

import { notificationKeys } from "./keys.ts";

/** Refresh the inbox and rail count together on activity and reconnection. */
export function useLiveInbox() {
  const { live, queryClient } = useServices();

  useEffect(
    () =>
      live.subscribe((event) => {
        if (
          event.type === "issueChanged" ||
          event.type === "decisionChanged" ||
          (event.type === "ready" && event.reconnected)
        )
          void queryClient.invalidateQueries(
            { queryKey: notificationKeys.all },
            { cancelRefetch: false },
          );
      }),
    [live, queryClient],
  );
}

/** The Inbox spans all projects; the shared stream runs its normal scope and size checks. */
export function useWatchInboxProjects() {
  const { live } = useServices();
  const { data: projects } = useProjectDirectory();

  useEffect(
    () => live.watch(projects?.map((project) => project.key) ?? []),
    [live, projects],
  );
}
