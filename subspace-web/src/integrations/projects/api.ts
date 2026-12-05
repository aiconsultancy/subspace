import type { ApiClient } from "@/lib/api/client.ts";
import type { IssueCounts, ProjectProgress } from "./types.ts";

/** One project by key; 404 when it does not exist or is not readable. */
export async function fetchProject(api: ApiClient, projectKey: string) {
  return api.unwrap(
    api.client.GET("/api/v1/projects/{reference}", {
      params: { path: { reference: projectKey } },
    }),
  );
}

/** Done and total from issue counts by state type. */
function progressFrom(groups: IssueCounts): ProjectProgress {
  let done = 0;
  let total = 0;

  for (const group of groups.groups) {
    if (group.stateType === "canceled" || group.stateType === "duplicate")
      continue;

    total += group.count;

    if (group.stateType === "completed") done += group.count;
  }

  return { done, total };
}

/** A project's issue progress, from counts only (no issues are read). */
export async function fetchProgress(
  api: ApiClient,
  projectKey: string,
): Promise<ProjectProgress> {
  const groups = await api.unwrap(
    api.client.GET("/api/v1/issues/groups", {
      params: {
        query: {
          project: projectKey,
          groupBy: "stateType",
          limitPerGroup: "0",
        },
      },
    }),
  );

  return progressFrom(groups);
}
