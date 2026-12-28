/** The documents that the signed-in person keeps in their menu, in their own order. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useOnDocumentChange } from "@/integrations/live/hooks.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { collectPages } from "@/lib/api/pages.ts";
import { usePendingWrites } from "@/lib/hooks/use-pending-writes.ts";

import { documentKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { DocumentListItem, DocumentPosition } from "./types.ts";

/** How often the menu reads the favourites again while the page is visible. */
export const favouritesRefreshMs = 60_000;

/** What the menu shows of a document. */
export type Favourite = Pick<
  DocumentListItem,
  "id" | "title" | "archivedAt" | "home"
>;

export type FavouriteChange = { readonly document: Favourite } & (
  | { readonly action: "add" }
  | { readonly action: "remove" }
  /** Before another favourite, or at the end. */
  | { readonly action: "move"; readonly position: DocumentPosition }
);

/** The list after a change. Making the change again leaves it as it is. */
function changed(
  items: readonly Favourite[],
  change: FavouriteChange,
): readonly Favourite[] {
  const { action, document } = change;
  const others = items.filter(({ id }) => id !== document.id);

  if (action === "remove") return others;

  if (action === "add")
    return others.length === items.length ? [...items, document] : items;

  const next = others.findIndex(({ id }) => id === change.position.before);

  return others.toSpliced(next === -1 ? others.length : next, 0, document);
}

/**
 * The favourites, with the changes on their way already made: one that fails
 * goes back by itself. The items are undefined until the first answer.
 */
function useItems(refetchInterval: number | false = false) {
  const { api } = useServices();

  const query = useQuery({
    queryKey: documentKeys.favourites,
    queryFn: async ({ signal }): Promise<readonly Favourite[]> => {
      const { items } = await collectPages(async (page) =>
        api.unwrap(
          api.client.GET("/api/v1/me/document-favourites", {
            params: { query: page },
            signal,
          }),
        ),
      );

      return items;
    },
    refetchInterval,
  });

  const pending = usePendingWrites<FavouriteChange>(documentKeys.favourites);
  let items = query.data;

  for (const change of pending)
    if (items && change) items = changed(items, change);

  return { query, items };
}

/**
 * The person's favourites for the menu. No live event tells of one that
 * another device adds, so the list is read again while the page is visible.
 */
export function useFavourites() {
  const { query, items = [] } = useItems(favouritesRefreshMs);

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
  return useItems().items?.some(({ id }) => id === documentId);
}

async function writeFavourite(api: ApiClient, change: FavouriteChange) {
  const params = { path: { documentId: change.document.id } };

  if (change.action === "remove")
    return api.unwrap(
      api.client.DELETE("/api/v1/me/document-favourites/{documentId}", {
        params,
      }),
    );

  return api.unwrap(
    api.client.PUT("/api/v1/me/document-favourites/{documentId}", {
      params,
      ...(change.action === "move" && { body: { position: change.position } }),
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
