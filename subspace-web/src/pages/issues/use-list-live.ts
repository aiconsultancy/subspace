import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";

/**
 * Keeps a list current: a change in a watched project reads the rows and
 * counts again, keeping what is shown; an access change forgets them (the
 * skeleton shows again) after `onAccessChange` has run.
 */
export function useListLive(
  projectKeys: readonly string[],
  onAccessChange: () => void,
) {
  const { queryClient } = useServices();

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: issueKeys.lists });
    void queryClient.invalidateQueries({ queryKey: issueKeys.counts });
  };

  useLiveRefresh(projectKeys, refresh);

  useOnAccessChange(() => {
    onAccessChange();
    void queryClient.resetQueries({ queryKey: issueKeys.all });
  });

  return refresh;
}
