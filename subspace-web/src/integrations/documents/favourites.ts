/** The documents that the signed-in person keeps in their menu, in their own order. */
import {
  queryOptions,
  useMutationState,
  useQuery,
} from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useOnDocumentChange } from "@/integrations/live/hooks.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { collectPages } from "@/lib/api/pages.ts";

import { documentKeys } from "./keys.ts";

import type { Mutation } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type { DocumentListItem } from "./types.ts";

/** How often the menu reads the favourites again while the page is visible. */
export const favouritesRefreshMs = 60_000;

/** What the menu shows of a document. */
export type Favourite = Pick<
  DocumentListItem,
  "id" | "title" | "archivedAt" | "home"
>;

/** A place in the list: before or after another favourite. */
export interface FavouritePlace {
  readonly side: "before" | "after";
  readonly anchorId: string;
}

export type FavouriteChange = { readonly document: Favourite } & (
  | { readonly action: "add" }
  | { readonly action: "remove" }
  | { readonly action: "move"; readonly place: FavouritePlace }
);

/** The list after a change. Making the change again leaves it as it is. */
function changed(
  items: readonly Favourite[],
  change: FavouriteChange,
): readonly Favourite[] {
  const { document } = change;
  const others = items.filter(({ id }) => id !== document.id);

  switch (change.action) {
    case "add": {
      return others.length === items.length ? [...items, document] : items;
    }

    case "remove": {
      return others;
    }

    case "move": {
      const { side, anchorId } = change.place;
      const anchor = others.findIndex(({ id }) => id === anchorId);

      return anchor === -1
        ? items
        : others.toSpliced(
            side === "before" ? anchor : anchor + 1,
            0,
            document,
          );
    }
  }
}

function favouritesQuery(api: ApiClient) {
  return queryOptions({
    queryKey: documentKeys.favourites,
    queryFn: async ({ signal }): Promise<readonly Favourite[]> => {
      const { items } = await collectPages(async (query) =>
        api.unwrap(
          api.client.GET("/api/v1/me/document-favourites", {
            params: { query },
            signal,
          }),
        ),
      );

      return items;
    },
  });
}

/** The changes that the API has not answered yet, oldest first. */
function usePendingChanges() {
  return useMutationState({
    filters: { mutationKey: documentKeys.favourites, status: "pending" },
    select: ({ state }: Mutation<unknown, Error, FavouriteChange>) =>
      state.variables,
  }).filter((change) => change !== undefined);
}

/**
 * The person's favourites, with the changes on their way already made: one
 * that fails goes back by itself. No live event tells of a favourite that
 * another device adds, so the list is read again while the page is visible.
 */
export function useFavourites() {
  const { api } = useServices();

  const query = useQuery({
    ...favouritesQuery(api),
    refetchInterval: favouritesRefreshMs,
  });

  let items = query.data ?? [];

  for (const change of usePendingChanges()) items = changed(items, change);

  useOnDocumentChange((id) => {
    if (id === null || query.data?.some((item) => item.id === id))
      void query.refetch();
  });

  return {
    items,
    /** The first answer is on its way, and nothing has gone wrong so far. */
    waiting: query.isLoading && query.failureCount === 0,
  };
}

/** Whether a document is a favourite; undefined until that is known. */
export function useIsFavourite(documentId: string) {
  const { api } = useServices();

  const { data } = useQuery({
    ...favouritesQuery(api),
    select: (items) => items.some(({ id }) => id === documentId),
  });

  const last = usePendingChanges().findLast(
    ({ action, document }) => document.id === documentId && action !== "move",
  );

  return last ? last.action === "add" : data;
}

async function writeFavourite(api: ApiClient, change: FavouriteChange) {
  const params = { path: { documentId: change.document.id } };

  if (change.action === "remove")
    return api.unwrap(
      api.client.DELETE("/api/v1/me/document-favourites/{documentId}", {
        params,
      }),
    );

  if (change.action === "add")
    return api.unwrap(
      api.client.PUT("/api/v1/me/document-favourites/{documentId}", {
        params,
      }),
    );

  const { side, anchorId } = change.place;

  return api.unwrap(
    api.client.PUT("/api/v1/me/document-favourites/{documentId}", {
      params,
      body: {
        position:
          side === "before" ? { before: anchorId } : { after: anchorId },
      },
    }),
  );
}

/**
 * Adds, removes or moves a favourite. The changes go out one after another,
 * so that a star pressed twice ends as the person left it. `onRefused` also
 * runs when the view that asked has gone.
 */
export function useChangeFavourites(
  onRefused: (change: FavouriteChange, error: Error) => void,
) {
  const { api, queryClient, sessionResets } = useServices();
  const queryKey = documentKeys.favourites;

  return useSessionMutation(sessionResets, {
    mutationKey: queryKey,
    scope: { id: "document-favourites" },
    networkMode: "always",
    mutationFn: async (change: FavouriteChange) => writeFavourite(api, change),
    onSuccess: (_answer, change) => {
      queryClient.setQueryData<readonly Favourite[]>(
        queryKey,
        (items) => items && changed(items, change),
      );
      void queryClient.invalidateQueries({ queryKey });
    },
    onError: (error, change) => {
      void queryClient.invalidateQueries({ queryKey });
      onRefused(change, error);
    },
  });
}
