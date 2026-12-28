import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionCountsQuery } from "@/integrations/decisions/queries.ts";
import { useActivityRefresh } from "@/integrations/live/activity.ts";

import { readFilters } from "./filters.ts";

const assignedToMe = readFilters({ assignedToMe: true });
const { status: _status, ...counted } = assignedToMe;
const countsKey = decisionKeys.counts(counted);

/** How many proposed decisions are assigned to the person, kept current while shown. */
export function useWaitingDecisions(shown = true) {
  const { api } = useServices();

  const { data } = useQuery({
    ...decisionCountsQuery(api, assignedToMe),
    enabled: shown,
  });

  useActivityRefresh(countsKey);

  return shown ? (data?.proposed ?? 0) : 0;
}
