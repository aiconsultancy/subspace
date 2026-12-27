import { decisionKeys } from "@/integrations/decisions/keys.ts";
import {
  liveProjectKeys,
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import {
  useDecisionCounts,
  useDecisionList,
} from "@/integrations/decisions/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
} from "@/integrations/live/hooks.ts";
import { useServices } from "@/app/services-context.ts";
import {
  loggableProjects,
  projectChoices,
  viewOnlyInitiatives,
} from "./access.ts";
import { useDecisionFilters } from "./use-decision-filters.ts";

/**
 * The decisions log's state: the filters from the address, the pages and
 * counts, what the person may do, and the live and access refreshes.
 */
export function useDecisionLog() {
  const filterState = useDecisionFilters();
  const { filters } = filterState;
  const identity = useIdentity();
  const { queryClient } = useServices();
  const directory = useProjectDirectory();

  const list = useDecisionList(filters);
  const counts = useDecisionCounts(filters);
  const projects = directory.data ?? [];

  const watched =
    filters.project === null
      ? [...liveProjectKeys(projects)]
      : [filters.project];

  // After a reconnection, read again what is shown, keeping it on screen.
  useLiveRefresh(watched, (change) => {
    if (change !== null) return;

    void queryClient.invalidateQueries({ queryKey: decisionKeys.lists });
    void queryClient.invalidateQueries({ queryKey: decisionKeys.allCounts });
  });

  // Access changed: what was shown may be out of reach now.
  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: decisionKeys.all });
  });

  return {
    ...filterState,
    list,
    counts,
    /** The one project the log is filtered to, once the directory names it. */
    project:
      filters.project === null
        ? undefined
        : projectByKey(projects, filters.project),
    loggable: loggableProjects(identity, projects),
    viewOnly: viewOnlyInitiatives(identity),
    projectChoices: projectChoices(projects),
    severalProjects: projects.length > 1,
  };
}
