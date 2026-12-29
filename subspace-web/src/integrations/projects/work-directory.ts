import { useMemo } from "react";

import { unlessGone } from "@/lib/api/errors.ts";
import { useInitiativeScope } from "@/lib/hooks/use-initiative-scope.ts";
import { projectByKey, useProjectDirectory } from "./directory.ts";

/** An explicit project link can open a readable project outside the work filter. */
export function useWorkDirectory(inProject = false, projectKey?: string) {
  const scope = useInitiativeScope();
  const directory = useProjectDirectory();
  const scoped = !inProject && scope.initiativeId !== null;
  const readable = unlessGone(directory.data, directory.error);

  const data = useMemo(() => {
    if (!scoped) return readable;

    if (!scope.selected) return;
    const ids = new Set(scope.initiatives.map(({ id }) => id));

    return readable?.filter(
      ({ initiativeId }) => initiativeId !== null && ids.has(initiativeId),
    );
  }, [readable, scoped, scope.selected, scope.initiatives]);

  const error = scoped && scope.error ? scope.error : directory.error;

  const outsideProject =
    scoped && data && projectKey && !projectByKey(data, projectKey)
      ? projectByKey(readable ?? [], projectKey)
      : undefined;

  return {
    data: outsideProject && data ? [...data, outsideProject] : data,
    scope,
    scoped,
    outsideProject,
    error,
    isPending: data === undefined && error === null,
    isRefetchError: directory.isRefetchError || (scoped && scope.refreshFailed),
    refetch: async () => {
      if (scoped) void scope.retry();

      return directory.refetch();
    },
  };
}
