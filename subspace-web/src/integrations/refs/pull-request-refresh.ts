import { focusManager } from "@tanstack/react-query";
import { useEffect } from "react";

import { useServices } from "@/app/services-context.ts";

import { refKeys } from "./keys.ts";

/** About as often as the API reads GitHub. */
const refreshMs = 60_000;

/**
 * Reads the pull requests on screen again every minute while the page is
 * visible: no live event covers them. One timer for the whole app reads them
 * together, so they still share their calls.
 */
export function usePullRequestRefresh() {
  const { queryClient } = useServices();

  useEffect(() => {
    const timer = setInterval(() => {
      if (focusManager.isFocused())
        void queryClient.refetchQueries({
          queryKey: refKeys.pullRequests,
          type: "active",
        });
    }, refreshMs);

    return () => {
      clearInterval(timer);
    };
  }, [queryClient]);
}
