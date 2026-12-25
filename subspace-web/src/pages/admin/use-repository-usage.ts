import { useQueries } from "@tanstack/react-query";
import { useServices } from "@/app/services-context.ts";
import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { projectRepositoriesQuery } from "@/integrations/projects/repositories.ts";

import type { Project } from "@/integrations/projects/types.ts";

/** Match the server's removal scope, including archived direct projects. */
export function useRepositoryUsage(initiativeId: string, enabled: boolean) {
  const { api } = useServices();
  const directory = useProjectDirectory();

  const projects = enabled
    ? (directory.data ?? []).filter(
        (item) => item.initiativeId === initiativeId,
      )
    : [];

  const reads = useQueries({
    queries: projects.map(({ key }) => projectRepositoriesQuery(api, key)),
  });

  const links = new Map<string, Project[]>();

  for (const [index, read] of reads.entries()) {
    const project = projects[index];

    if (!project) continue;

    for (const { repository } of read.data?.items ?? []) {
      const key = repository.toLowerCase();
      const linked = links.get(key) ?? [];
      linked.push(project);
      links.set(key, linked);
    }
  }

  return {
    links,
    failed:
      enabled && (directory.isError || reads.some((read) => read.isError)),
    checking:
      enabled && (directory.isPending || reads.some((read) => read.isPending)),
    handleRetry: () => {
      if (directory.isError) void directory.refetch();

      for (const read of reads) {
        if (read.isError) void read.refetch();
      }
    },
  };
}
