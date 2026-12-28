import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { useDecisionList } from "@/integrations/decisions/queries.ts";
import {
  useActivityRefresh,
  useWatchAllProjects,
} from "@/integrations/live/activity.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { readFilters } from "@/pages/decisions/filters.ts";

/** The same read as `/decisions?assignedToMe=true`. */
const filters = readFilters({ assignedToMe: true });

/** The open decisions assigned to the person, kept current by live updates. */
export function useAssignedDecisions() {
  const { queryClient } = useServices();
  const list = useDecisionList(filters);
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  useWatchAllProjects();
  useActivityRefresh(decisionKeys.lists);

  // As on the Decisions page: what was shown may be out of reach now.
  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: decisionKeys.lists });
  });

  return { list, items };
}
