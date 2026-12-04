import type { ApiClient } from "@/lib/api/client.ts";
import type {
  IssueCounts,
  IssueListQuery,
  ProjectProgress,
  Tracker,
} from "./project-types.ts";

/** The most tracker pages the overview reads (200 each, the API's cap). */
const trackerPages = 5;

/** One project by key; 404 when it does not exist or is not readable. */
export async function fetchProject(api: ApiClient, projectKey: string) {
  return api.unwrap(
    api.client.GET("/api/v1/projects/{reference}", {
      params: { path: { reference: projectKey } },
    }),
  );
}

async function collectTrackers(
  api: ApiClient,
  projectKey: string,
  cursor: string | undefined,
  found: readonly Tracker[],
  pagesLeft: number,
): Promise<readonly Tracker[]> {
  const query: IssueListQuery = {
    project: projectKey,
    type: "tracker",
    limit: "200",
  };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/issues", { params: { query } }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null || pagesLeft <= 1
    ? all
    : collectTrackers(api, projectKey, page.nextCursor, all, pagesLeft - 1);
}

/** A project's trackers in the API's order (up to five pages). */
export async function fetchTrackers(api: ApiClient, projectKey: string) {
  return collectTrackers(api, projectKey, undefined, [], trackerPages);
}

/** Done and total from issue counts by state type. */
export function progressFrom(groups: IssueCounts): ProjectProgress {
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
