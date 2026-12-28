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

import type { Project } from "@/integrations/projects/types.ts";
import type { ApiClient } from "@/lib/api/client.ts";
import type {
  ArchivedChildren,
  DocumentListItem,
  DocumentMove,
  NewDocument,
} from "./types.ts";

/** The most levels a tree can have. */
export const maxDocumentLevels = 5;

/**
 * How often a tree on screen is read again while the page is visible: no
 * live event covers a page that someone adds, moves or archives.
 */
export const treeRefreshMs = 60_000;

/** The pages directly below another, in their set order. */
export function useChildDocuments(projectKey: string, parentId: string) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.children(projectKey, parentId),
    queryFn: async () => fetchDocuments(api, { parentId }),
    refetchInterval: treeRefreshMs,
  });
}

/**
 * Every page of a project's tree, read afresh. Archived pages are included:
 * they keep their place in the tree and count towards its levels.
 */
export function useDocumentTree({ id, key }: Pick<Project, "id" | "key">) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.tree(key),
    queryFn: async () =>
      fetchDocuments(api, {
        homeKind: "project",
        homeId: id,
        includeArchived: "true",
      }),
    staleTime: 0,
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
    await Promise.all(
      [projectKeys.perProject, documentKeys.allSearches, issueKeys.details].map(
        async (queryKey) => queryClient.invalidateQueries({ queryKey }),
      ),
    );
  };

  return useSessionMutation(sessionResets, {
    mutationFn: async (variables: Variables) => write(api, variables),
    onSuccess: refresh,
    onError: refresh,
  });
}

export function useCreateDocument() {
  return useTreeWrite(async (api, body: NewDocument) =>
    createDocument(api, body),
  );
}

type MovedDocument = Pick<DocumentListItem, "id" | "version">;

/** Moves a page, with every page below it, to the end of another page's or the top's children. */
export function useMoveDocument() {
  return useTreeWrite(
    async (
      api,
      {
        document,
        parentId,
      }: {
        readonly document: MovedDocument;
        readonly parentId: string | null;
      },
    ) =>
      moveDocument(api, document.id, { version: document.version, parentId }),
  );
}

/** Before or after a sibling, or at that end when no sibling is there. */
function positionBeside(
  neighbour: string | undefined,
  above: boolean,
): NonNullable<DocumentMove["position"]> {
  if (neighbour === undefined) return { at: above ? "first" : "last" };

  return above ? { before: neighbour } : { after: neighbour };
}

export type OrderDirection = "up" | "down";

/**
 * Moves a page past the sibling next to it. The siblings are read first, as
 * the neighbour can be on another page of the list.
 */
export function useOrderDocument() {
  return useTreeWrite(
    async (
      api,
      {
        document: { id, version, parentId, home },
        direction,
      }: {
        readonly document: DocumentListItem;
        readonly direction: OrderDirection;
      },
    ) => {
      const siblings = await fetchDocuments(api, {
        parentId: parentId ?? "none",
        ...(home && { homeKind: home.kind, homeId: home.id }),
      });

      const index = siblings.findIndex((sibling) => sibling.id === id);
      const above = direction === "up";

      const neighbour =
        index === -1 ? undefined : siblings[index + (above ? -1 : 1)];

      return moveDocument(api, id, {
        version,
        parentId,
        position: positionBeside(neighbour?.id, above),
      });
    },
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
