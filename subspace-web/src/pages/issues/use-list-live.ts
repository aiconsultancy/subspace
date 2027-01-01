import { useCallback } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";

const listReads = [issueKeys.lists, issueKeys.allTrackers, issueKeys.counts];

/**
 * Keeps a list current: a change in a watched project reads the rows and
 * counts again, keeping what is shown; an access change forgets them (the
 * skeleton shows again) after `onAccessChange` has run. Returns the retry
 * for a failed read.
 */
export function useListLive(
  projectKeys: readonly string[],
  onAccessChange: () => void,
) {
  const { queryClient } = useServices();

  useLiveRefresh(projectKeys, () => {
    for (const queryKey of listReads) refreshReads(queryClient, { queryKey });
  });

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: issueKeys.all });
  });

  return useCallback(() => {
    for (const queryKey of listReads)
      void queryClient.invalidateQueries({ queryKey });
  }, [queryClient]);
}
