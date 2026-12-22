import { useCallback, useEffect, useRef } from "react";

import type { QueryClient } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";

/** Cooldown window for coalescing bursts of SSE issue events into batched invalidations. */
const coalesceMs = 80;

async function cancelAndMarkStale(queryClient: QueryClient) {
  await Promise.all([
    queryClient.cancelQueries({ queryKey: issueKeys.lists }),
    queryClient.cancelQueries({ queryKey: issueKeys.allTrackers }),
    queryClient.cancelQueries({ queryKey: issueKeys.counts }),
  ]);
  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: issueKeys.allTrackers,
      refetchType: "none",
    }),
    queryClient.invalidateQueries({
      queryKey: issueKeys.lists,
      refetchType: "none",
    }),
    queryClient.invalidateQueries({
      queryKey: issueKeys.counts,
      refetchType: "none",
    }),
  ]);
}

/**
 * Keeps a list current: a change in a watched project reads the rows and
 * counts again, keeping what is shown; an access change forgets them (the
 * skeleton shows again) after `onAccessChange` has run. Rapid bursts of
 * live events are coalesced (leading microtask + trailing cooldown) into
 * batched invalidations.
 */
export function useListLive(
  projectKeys: readonly string[],
  onAccessChange: () => void,
) {
  const { queryClient } = useServices();

  const state = useRef({
    mounted: true,
    microtaskPending: false,
    dirty: false,
    cooldown: undefined as ReturnType<typeof setTimeout> | undefined,
  });

  const invalidate = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: issueKeys.lists });
    void queryClient.invalidateQueries({ queryKey: issueKeys.allTrackers });
    void queryClient.invalidateQueries({ queryKey: issueKeys.counts });
  }, [queryClient]);

  const clearPending = useCallback(() => {
    const current = state.current;

    current.microtaskPending = false;
    current.dirty = false;

    if (current.cooldown !== undefined) {
      clearTimeout(current.cooldown);
      current.cooldown = undefined;
    }
  }, []);

  useEffect(() => {
    const current = state.current;

    current.mounted = true;

    return () => {
      const hadPending = current.dirty || current.microtaskPending;

      current.mounted = false;
      clearPending();

      if (hadPending) {
        void cancelAndMarkStale(queryClient);
      }
    };
  }, [clearPending, queryClient]);

  const scheduleRefresh = useCallback(() => {
    const current = state.current;

    if (current.cooldown !== undefined) {
      current.dirty = true;

      return;
    }

    if (current.microtaskPending) return;

    current.microtaskPending = true;
    queueMicrotask(() => {
      if (!current.microtaskPending || !current.mounted) return;

      current.microtaskPending = false;
      invalidate();
      current.cooldown = setTimeout(() => {
        current.cooldown = undefined;

        if (current.dirty && current.mounted) {
          current.dirty = false;
          invalidate();
        }
      }, coalesceMs);
    });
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
