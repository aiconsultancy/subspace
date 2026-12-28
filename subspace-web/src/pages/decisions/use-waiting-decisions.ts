import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { decisionCountsQuery } from "@/integrations/decisions/queries.ts";
import { useActivityRefresh } from "@/integrations/live/activity.ts";

import { readFilters } from "./filters.ts";

const assignedToMe = readFilters({ assignedToMe: true });
const { status: _status, ...counted } = assignedToMe;
const countsKey = decisionKeys.counts(counted);

/** How many proposed decisions are assigned to the person, kept current. */
export function useWaitingDecisions() {
  const { api } = useServices();

  const { data } = useQuery(decisionCountsQuery(api, assignedToMe));

  useActivityRefresh(countsKey);

  return data?.proposed ?? 0;
}
