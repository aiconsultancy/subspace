import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
} from "@/integrations/live/hooks.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";

/**
 * Keeps the log and its counts current: a changed decision or a reconnection
 * reads them again in place; an access change clears them, as what was shown
 * may be out of reach now.
 */
export function useLogRefresh(projectKeys: readonly string[]) {
  const { queryClient } = useServices();

  const refresh = () => {
    refreshReads(queryClient, { queryKey: decisionKeys.lists });
    refreshReads(queryClient, { queryKey: decisionKeys.allCounts });
  };

  useOnDecisionChange(refresh);
  useLiveRefresh(projectKeys, (change) => {
    if (change === null) refresh();
  });
  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: decisionKeys.all });
  });
}
