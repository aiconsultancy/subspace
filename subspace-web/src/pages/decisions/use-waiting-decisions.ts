import { useWorkDirectory } from "@/integrations/projects/work-directory.ts";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionCountsQuery } from "@/integrations/decisions/queries.ts";
import {
  affectsDecisions,
  useActivityRefresh,
} from "@/integrations/live/activity.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { usePhone } from "@/lib/hooks/use-phone.ts";

import { readFilters } from "./filters.ts";

const assignedToMe = readFilters({ assignedToMe: true });
const { status: _status, ...counted } = assignedToMe;
const countsKey = decisionKeys.counts(counted);

/** How many proposed decisions are assigned to the person; 0 when not `shown`. */
function useWaitingDecisions(shown: boolean) {
  const { api } = useServices();

  const directory = useWorkDirectory();

  const filters = directory.scoped
    ? {
        ...assignedToMe,
        projectIds: (directory.data ?? []).map(({ id }) => id).toSorted(),
      }
    : assignedToMe;

  const { data } = useQuery({
    ...decisionCountsQuery(api, filters),
    enabled: shown && filters.projectIds?.length !== 0,
  });

  return shown ? (data?.proposed ?? 0) : 0;
}

/** The bottom bar's count, kept current, and cleared when the person's access changes. */
export function useLiveWaitingDecisions() {
  const { queryClient } = useServices();

  // The key that the Decisions page refreshes, so that both share the reads.
  useActivityRefresh(decisionKeys.allCounts, affectsDecisions);
  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: countsKey });
  });

  return useWaitingDecisions(true);
}

/**
 * The bottom bar's count, for the page it is of: undefined on a wide screen,
 * where nothing shows it, and until something waits. After that it stays, at 0
 * too, so that what shows it never goes from under a finger or the focus.
 */
export function useWaitingOnPhone(everyProject: boolean) {
  const shown = usePhone() && everyProject;
  const waiting = useWaitingDecisions(shown);
  const [had, setHad] = useState(false);

  if (waiting > 0 && !had) setHad(true);

  return shown && had ? waiting : undefined;
}
