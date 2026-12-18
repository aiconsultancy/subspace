import { useCallback, useEffect, useRef } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";

/** Window for coalescing a burst of SSE issue events into one invalidation. */
const coalesceMs = 80;

/**
 * Keeps a list current: a change in a watched project reads the rows and
 * counts again, keeping what is shown; an access change forgets them (the
 * skeleton shows again) after `onAccessChange` has run. Rapid bursts of
 * live events are coalesced into a single batched invalidation.
 */
export function useListLive(
  projectKeys: readonly string[],
  onAccessChange: () => void,
) {
  const { queryClient } = useServices();
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: issueKeys.lists });
    void queryClient.invalidateQueries({ queryKey: issueKeys.counts });
  }, [queryClient]);

  const clearPending = useCallback(() => {
    if (pending.current !== undefined) {
      clearTimeout(pending.current);
      pending.current = undefined;
    }
  }, []);

  useEffect(() => clearPending, [clearPending]);

  const scheduleRefresh = useCallback(() => {
    if (pending.current !== undefined) return;

    pending.current = setTimeout(() => {
      pending.current = undefined;
      invalidate();
    }, coalesceMs);
  }, [invalidate]);

  useLiveRefresh(projectKeys, scheduleRefresh);

  useOnAccessChange(() => {
    clearPending();
    onAccessChange();
    void queryClient.resetQueries({ queryKey: issueKeys.all });
  });

  return useCallback(() => {
    clearPending();
    invalidate();
  }, [clearPending, invalidate]);
}
