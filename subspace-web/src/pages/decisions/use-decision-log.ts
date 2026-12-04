import { getRouteApi } from "@tanstack/react-router";

import { decisionKeys } from "@/integrations/decisions/keys.ts";
import {
  liveProjectKeys,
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
import { byName, loggableProjects, viewOnlyInitiatives } from "./access.ts";
import { lifecycleIn, readFilters, searchFor } from "./filters.ts";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";

const route = getRouteApi("/_shell/decisions/");

export interface FilterChange {
  readonly replace: boolean;
}

/**
 * The decisions log's state: the filters from the address, the pages and
 * counts, what the person may do, and the live and access refreshes.
 */
export function useDecisionLog() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const identity = useIdentity();
  const { auth, queryClient } = useServices();
  const directory = useProjectDirectory();

  const lifecycle = lifecycleIn(identity.me.features);
  const filters = readFilters(search, lifecycle);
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

  const change = (
    next: Partial<DecisionFilters>,
    { replace }: FilterChange,
  ) => {
    void navigate({ search: searchFor({ ...filters, ...next }), replace });
  };

  return {
    filters,
    lifecycle,
    list,
    counts,
    change,
    loggable: loggableProjects(identity, projects),
    viewOnly: viewOnlyInitiatives(identity),
    projectChoices: byName(projects).map(({ key, name }) => ({ key, name })),
    severalProjects: projects.length > 1,
    signIn: () => {
      auth.noteUnauthorised();
    },
  };
}
