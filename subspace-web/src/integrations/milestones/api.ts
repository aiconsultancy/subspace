import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { Milestone } from "./types.ts";

/** Every milestone of a project, every page up to the cap. */
export async function fetchMilestones(
  api: ApiClient,
  projectKey: string,
): Promise<readonly Milestone[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/projects/{reference}/milestones", {
        params: {
          path: { reference: projectKey },
          query: page,
        },
      }),
    ),
  );

  return items;
}
