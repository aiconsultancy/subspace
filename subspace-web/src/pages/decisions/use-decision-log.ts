import { useWorkDirectory } from "@/integrations/projects/work-directory.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import {
  liveProjectKeys,
  projectByKey,
} from "@/integrations/projects/directory.ts";
import {
  useDecisionCounts,
  useDecisionList,
} from "@/integrations/decisions/queries.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useLiveRefresh,
  useOnAccessChange,
  useOnDecisionChange,
} from "@/integrations/live/hooks.ts";
import { useServices } from "@/app/services-context.ts";
import {
  loggableProjects,
  projectChoices,
  viewOnlyInitiatives,
} from "./access.ts";
import { useDecisionFilters } from "./use-decision-filters.ts";
import { useWaitingOnPhone } from "./use-waiting-decisions.ts";

/**
 * The decisions log's state: the filters from the address, the pages and
 * counts, what the person may do, and the live and access refreshes.
 */
export function useDecisionLog() {
  const filterState = useDecisionFilters();

  const identity = useIdentity();
  const { queryClient } = useServices();
  const { project: asked } = filterState.filters;
  const directory = useWorkDirectory(filterState.inProject, asked ?? undefined);
  const projects = directory.data ?? [];

  const filters = {
    ...filterState.filters,
    ...(directory.scoped && {
      projectIds: projects.map(({ id }) => id).toSorted(),
    }),
  };

  const list = useDecisionList(filters);
  const counts = useDecisionCounts(filters);
  const waiting = useWaitingOnPhone(filters.project === null);

  const project =
    filters.project === null
      ? undefined
      : projectByKey(projects, filters.project);

  const choices = filterState.inProject
    ? projects.filter((item) => item.key === project?.key)
    : projects;

  const unnamed =
    filters.project !== null && project === undefined && !directory.isPending;

  const watched =
    filters.project === null
      ? [...liveProjectKeys(projects)]
      : [filters.project];

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: decisionKeys.lists });
    void queryClient.invalidateQueries({ queryKey: decisionKeys.allCounts });
  };

  useOnDecisionChange(refresh);

  // After a reconnection, read again what is shown, keeping it on screen.
  useLiveRefresh(watched, (change) => {
    if (change === null) refresh();
  });

  // Access changed: what was shown may be out of reach now.
  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: decisionKeys.all });
  });

  return {
    ...filterState,
    filters,
    directory,
    list,
    counts,
    /** The one project the log is filtered to, once the directory names it. */
    project,
    /** The project asked for is not in the directory, or that did not load. */
    unnamed,
    /** This person can open no such project. */
    projectMissing: unnamed && directory.data !== undefined,
    waiting,
    loggable: loggableProjects(identity, choices),
    viewOnly: viewOnlyInitiatives(identity),
    projectChoices: projectChoices(choices),
    severalProjects: projects.length > 1,
  };
}
