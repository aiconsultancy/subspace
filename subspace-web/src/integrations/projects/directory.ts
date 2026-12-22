/**
 * The project directory: every project the person can read. The shell and
 * the live connection need it before any page, so it is kept apart from
 * the per-project reads in `api.ts` and `queries.ts`, which load with the
 * pages.
 */
import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { collectPages } from "@/lib/api/pages.ts";

import { projectReads } from "./read-keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { Project } from "./types.ts";

/** Every project the person can read, archived ones included, every page up to the cap. */
export async function fetchProjectDirectory(
  api: ApiClient,
): Promise<readonly Project[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/projects", {
        params: {
          query: {
            includeArchived: "true",
            ...page,
          },
        },
      }),
    ),
  );

  return items;
}

/** Keys of the projects that a live stream may watch (readable, not archived). */
export function liveProjectKeys(projects: readonly Project[]) {
  return new Set(
    projects.flatMap((project) => (project.archived ? [] : [project.key])),
  );
}

/** Finds a project by key, ignoring case. */
export function projectByKey(projects: readonly Project[], key: string) {
  const wanted = key.toUpperCase();

  return projects.find((project) => project.key.toUpperCase() === wanted);
}

/**
 * Every readable project, archived included. Pages use it to resolve keys
 * and names; live updates use it to know which keys a stream may watch.
 */
export function projectDirectoryQuery(api: ApiClient) {
  return queryOptions({
    queryKey: projectReads.directory,
    queryFn: async () => fetchProjectDirectory(api),
  });
}

export function cachedProjectDirectory(queryClient: QueryClient) {
  return queryClient.getQueryData<readonly Project[]>(projectReads.directory);
}

/** Loads the directory afresh. */
export async function reloadProjectDirectory(
  queryClient: QueryClient,
  api: ApiClient,
) {
  return queryClient.query({
    ...projectDirectoryQuery(api),
    staleTime: 0,
  });
}

export function useProjectDirectory() {
  const { api } = useServices();

  return useQuery(projectDirectoryQuery(api));
}
