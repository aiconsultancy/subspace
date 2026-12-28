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
import { usePhone } from "@/lib/hooks/use-phone.ts";
import {
  loggableProjects,
  projectChoices,
  viewOnlyInitiatives,
} from "./access.ts";
import { useDecisionFilters } from "./use-decision-filters.ts";
import { useWaitingDecisions } from "./use-waiting-decisions.ts";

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
  // The count on the phone's bottom bar, which is of every project. Elsewhere,
  // and on one project's page, nothing shows it.
  const waiting = useWaitingDecisions(usePhone() && filters.project === null);
  const projects = directory.data ?? [];

  const project =
    filters.project === null
      ? undefined
      : projectByKey(projects, filters.project);

  const unnamed =
    filters.project !== null && project === undefined && !directory.isPending;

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
    project,
    /** The project asked for is not in the directory, or that did not load. */
    unnamed,
    /** This person can open no such project. */
    projectMissing: unnamed && directory.data !== undefined,
    waiting,
    loggable: loggableProjects(identity, projects),
    viewOnly: viewOnlyInitiatives(identity),
    projectChoices: projectChoices(projects),
    severalProjects: projects.length > 1,
  };
}
