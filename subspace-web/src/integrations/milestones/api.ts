import type { ApiClient } from "@/lib/api/client.ts";
import type { Milestone, MilestoneQuery } from "./types.ts";

async function collect(
  api: ApiClient,
  projectKey: string,
  cursor: string | undefined,
  found: readonly Milestone[],
): Promise<readonly Milestone[]> {
  const query: MilestoneQuery = { limit: "200" };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/projects/{reference}/milestones", {
      params: { path: { reference: projectKey }, query },
    }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null
    ? all
    : collect(api, projectKey, page.nextCursor, all);
}

/** Every milestone of a project, every page. */
export async function fetchMilestones(api: ApiClient, projectKey: string) {
  return collect(api, projectKey, undefined, []);
}
