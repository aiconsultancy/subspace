import type { ApiClient } from "@/lib/api/client.ts";
import type { Project, ProjectQuery } from "./types.ts";

const pageSize = "200";

async function collect(
  api: ApiClient,
  cursor: string | undefined,
  found: readonly Project[],
): Promise<readonly Project[]> {
  const query: ProjectQuery = { includeArchived: "true", limit: pageSize };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/projects", { params: { query } }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null ? all : collect(api, page.nextCursor, all);
}

/** Every project the person can read, archived ones included, every page. */
export async function fetchProjectDirectory(api: ApiClient) {
  return collect(api, undefined, []);
}
