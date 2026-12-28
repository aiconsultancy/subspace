/**
 * The page tree of a project's or an initiative's documents: a page's child
 * pages, and the writes that create, move, order and archive pages.
 */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { issueKeys } from "@/integrations/issues/keys.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

import {
  archiveDocument,
  createDocument,
  fetchDocuments,
  moveDocument,
  unarchiveDocument,
} from "./api.ts";
import { documentKeys } from "./keys.ts";
import { documentReads } from "./read-keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ArchivedChildren,
  DocumentListItem,
  DocumentMove,
  NewDocument,
} from "./types.ts";

/**
 * How often a tree on screen is read again while the page is visible: no
 * live event covers a page that someone adds, moves or archives.
 */
export const treeRefreshMs = 60_000;

/**
 * The pages directly below another, in their set order. Name the project
 * that it is read in, if any; pass `enabled: false` without child pages.
 */
export function useChildDocuments(
  parentId: string,
  projectKey: string | undefined,
  enabled: boolean,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.children(parentId, projectKey),
    queryFn: async ({ signal }) => fetchDocuments(api, { parentId }, signal),
    refetchInterval: treeRefreshMs,
    enabled,
  });
}

/**
 * One write can change the lists, paths and counts of many pages, so all are
 * read again, with the lists that an issue links documents from and shows
 * them in: an archived page leaves the one and is marked in the other.
 */
function useTreeWrite<Data, Variables>(
  write: (api: ApiClient, variables: Variables) => Promise<Data>,
) {
  const { api, queryClient, sessionResets } = useServices();

  const refresh = async () => {
    await Promise.all([
      ...[
        projectKeys.perProject,
        documentKeys.allSearches,
        issueKeys.details,
      ].map(async (queryKey) => queryClient.invalidateQueries({ queryKey })),
      // Every document read by its ID, with its child pages.
      queryClient.invalidateQueries({
        queryKey: documentReads,
        predicate: ({ queryKey }) => queryKey.includes("place"),
      }),
    ]);
  };

  return useSessionMutation(sessionResets, {
    // Without a network it fails and says so. It must not go out later.
    networkMode: "always",
    mutationFn: async (variables: Variables) => write(api, variables),
    onSuccess: refresh,
    // Nobody waits for the lists to learn that a write failed.
    onError: () => {
      void refresh();
    },
  });
}

export function useCreateDocument() {
  return useTreeWrite(async (api, body: NewDocument) =>
    createDocument(api, body),
  );
}

type MoveVariables = Omit<DocumentMove, "version"> & {
  readonly document: Pick<DocumentListItem, "id" | "version">;
};

/** Moves a page, with every page below it: under another one, to the top, or past a page beside it. */
export function useMoveDocument() {
  return useTreeWrite(
    async (
      api,
      { document: { id, version }, parentId, ...place }: MoveVariables,
    ) => moveDocument(api, id, { version, parentId, ...place }),
  );
}

/** Archives a page; `children` says what becomes of the pages below it. */
export function useArchiveDocument() {
  return useTreeWrite(
    async (
      api,
      {
        documentId,
        children,
      }: {
        readonly documentId: string;
        readonly children: ArchivedChildren | undefined;
      },
    ) => archiveDocument(api, documentId, children),
  );
}

/** Unarchives one page. The pages below it stay as they are. */
export function useUnarchiveDocument() {
  return useTreeWrite(async (api, documentId: string) =>
    unarchiveDocument(api, documentId),
  );
}
