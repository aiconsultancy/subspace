import { queryOptions, useQuery } from "@tanstack/react-query";
import { createContext, use, useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { projectDirectoryQuery } from "@/integrations/projects/directory.ts";
import { compileRefPattern } from "@/lib/refs/ref-pattern.ts";

import { apiRefResolver } from "./api.ts";
import { refKeys } from "./keys.ts";

import type { RefResolver, RefTarget } from "./types.ts";
import type { RefPattern } from "@/lib/refs/ref-pattern.ts";

/**
 * Resolving keys for tiles. Each key is read once and shared by every tile
 * that shows it; a key that does not resolve stays plain text. On an access
 * change every resolved key is forgotten and read again (the reset is
 * registered in `app/services.ts`), so a key the reader can no longer open
 * turns back into text.
 */

/** How long a resolved key counts as fresh. */
const REF_STALE_MS = 60_000;

/**
 * Replaces the API resolver below it, for tests and previews:
 * `<RefResolverContext value={resolver}>…</RefResolverContext>`.
 */
export const RefResolverContext = createContext<RefResolver | null>(null);

/** The resolver in use: the injected one, else the API's. */
export function useRefResolver(): RefResolver {
  const injected = use(RefResolverContext);
  const { api, queryClient } = useServices();

  return useMemo(
    () => injected ?? apiRefResolver(api, queryClient),
    [injected, api, queryClient],
  );
}

export function refQuery(resolver: RefResolver, target: RefTarget) {
  return queryOptions({
    queryKey: refKeys.ref(target.kind, target.key),
    queryFn: async () => resolver(target),
    staleTime: REF_STALE_MS,
  });
}

/** A key's tile data: undefined while loading or after a failure, null when it does not resolve. */
export function useResolvedRef(target: RefTarget) {
  const resolver = useRefResolver();
  const { data } = useQuery(refQuery(resolver, target));

  return data;
}

/**
 * The recogniser for the keys of every project the reader can see, built
 * once per project directory. Null until the directory has loaded, and
 * for a reader who is not signed in.
 */
export function useRefPattern(): RefPattern | null {
  const { api, auth } = useServices();

  const { data } = useQuery({
    ...projectDirectoryQuery(api),
    enabled: auth.isSignedIn(),
  });

  return useMemo(
    () =>
      data === undefined
        ? null
        : compileRefPattern(data.map((project) => project.key)),
    [data],
  );
}

/**
 * Keeps the resolved issue keys of these projects current: a live change
 * to an issue re-reads its tile, and a reconnection re-reads them all. A
 * tile reads through the issue's own query, so that is marked stale first
 * (without fetching it here), and the tile's read fetches the issue again.
 * A read of the issue already under way may answer as of before this
 * change, and the tile's read would reuse it, so that read starts again.
 */
export function useLiveRefs(projectKeys: readonly string[]) {
  const { queryClient } = useServices();

  useLiveRefresh(projectKeys, (change) => {
    const issues = {
      queryKey:
        change === null
          ? issueKeys.details
          : issueKeys.detail(change.identifier),
      exact: change !== null,
    };

    void queryClient.invalidateQueries({ ...issues, refetchType: "none" });
    void queryClient.refetchQueries(
      {
        ...issues,
        predicate: (query) => query.state.fetchStatus === "fetching",
      },
      { cancelRefetch: true },
    );
    void queryClient.invalidateQueries({
      queryKey:
        change === null ? refKeys.all : refKeys.ref("issue", change.identifier),
    });
  });
}
