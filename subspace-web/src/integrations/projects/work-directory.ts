import { useMemo } from "react";

import { unlessGone } from "@/lib/api/errors.ts";
import { useInitiativeScope } from "@/lib/hooks/use-initiative-scope.ts";
import { projectByKey, useProjectDirectory } from "./directory.ts";

/** Project routes and record links are independent of the global work filter. */
export function useWorkDirectory(inProject = false) {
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

  // Changing initiative invalidates an old project filter, but an unknown
  // project must still show the usual missing-project state.
  function outside(key: string | undefined) {
    return (
      scoped &&
      key !== undefined &&
      projectByKey(readable ?? [], key) !== undefined &&
      !projectByKey(data ?? [], key)
    );
  }

  return {
    data,
    scope,
    scoped,
    outside,
    error,
    isPending: data === undefined && error === null,
    isRefetchError: directory.isRefetchError || (scoped && scope.refreshFailed),
    refetch: async () => {
      if (scoped) void scope.retry();

      return directory.refetch();
    },
  };
}
