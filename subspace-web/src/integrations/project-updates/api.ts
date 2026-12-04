import type { ApiClient } from "@/lib/api/client.ts";
import type { ProjectUpdate } from "./types.ts";

/** The latest project update with its text, or null when there is none. */
export async function fetchLatestUpdate(
  api: ApiClient,
  projectKey: string,
): Promise<ProjectUpdate | null> {
  const page = await api.unwrap(
    api.client.GET("/api/v1/projects/{reference}/updates", {
      params: {
        path: { reference: projectKey },
        query: { limit: "1", includeContent: "true" },
      },
    }),
  );

  return page.items[0] ?? null;
}
