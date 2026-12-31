import { queryOptions, useQueries, useQuery } from "@tanstack/react-query";
import { createContext, use, useEffect, useMemo } from "react";

import { useServices } from "@/app/services-context.ts";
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

/** The identifiers of the decisions an issue's activity logged, by UUID. */
export function useDecisionKeys(ids: readonly string[]) {
  const { queryClient } = useServices();
  const resolver = useRefResolver();

  async function resolve(target: RefTarget) {
    const decision = await resolver(target);

    if (decision !== null) {
      const tile = refKeys.ref("decision", decision.key);

      // The entry shows this decision's tile next, which need not read it again.
      if (queryClient.getQueryState(tile) === undefined)
        queryClient.setQueryData(tile, decision);
    }

    return decision;
  }

  const results = useQueries({
    queries: ids.map((id) => ({
      ...refQuery(resolve, { kind: "decision", key: id }),
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
    })),
  });

  return new Map(
    ids.flatMap((id, index) => {
      const key = results[index]?.data?.key;

      return key === undefined ? [] : [[id, key] as const];
    }),
  );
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

/** Tiles contribute watched projects. One session listener refreshes all tiles. */
export function useLiveRefs(projectKeys: readonly string[]) {
  const { live } = useServices();
  const keys = projectKeys.join(",");
  useEffect(
    () => (keys === "" ? undefined : live.watch(keys.split(","))),
    [keys, live],
  );
}
