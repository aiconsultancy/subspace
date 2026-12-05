import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";

import { fetchMilestones } from "./api.ts";
import { milestoneKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";

export function milestonesQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: milestoneKeys.list(projectKey),
    queryFn: async () => fetchMilestones(api, projectKey),
  });
}

/** A project's milestones, while `enabled` and once a project is known. */
export function useMilestones(projectKey: string | null, enabled = true) {
  const { api } = useServices();

  return useQuery({
    ...milestonesQuery(api, projectKey ?? ""),
    enabled: enabled && projectKey !== null,
  });
}
