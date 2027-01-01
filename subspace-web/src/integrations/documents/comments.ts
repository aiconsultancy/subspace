/** The comments on a project's or an initiative's document. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useWatchAllProjects } from "@/integrations/live/activity.ts";
import {
  useOnDocumentComment,
  useRefreshReads,
} from "@/integrations/live/hooks.ts";
import { collectPages } from "@/lib/api/pages.ts";
import {
  MAX_THREAD_REPLY_CONCURRENCY,
  mapWithConcurrency,
} from "@/lib/map-with-concurrency.ts";

import { documentKeys } from "./keys.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { components, operations } from "@/lib/api/generated/schema.d.ts";

export type DocumentComment = components["schemas"]["DocumentComment"];

/** The text that a new comment is about. */
export type NewPassage = NonNullable<
  operations["documentComments.createDocumentComment"]["requestBody"]["content"]["application/json"]["passage"]
>;

export interface DocumentThread {
  readonly root: DocumentComment;
  /** Oldest first. */
  readonly replies: readonly DocumentComment[];
  /** The reader's cap left out some replies. */
  readonly more: boolean;
}

/** What there is to read of a document's threads. */
export interface DocumentThreads {
  /** Oldest first. */
  readonly threads: readonly DocumentThread[];
  /** The reader's cap left out some threads. */
  readonly more: boolean;
}

/** `items` with `item` for the one that `isOld` finds, or else at the end. */
function put<Item>(
  items: readonly Item[],
  item: Item,
  isOld: (other: Item) => boolean,
) {
  return items.some((other) => isOld(other))
    ? items.map((other) => (isOld(other) ? item : other))
    : [...items, item];
}

/**
 * The threads with a comment that was just saved, new or changed. They stay as
 * they are when they already have a later version of it, by someone else.
 */
export function withComment(
  data: DocumentThreads,
  saved: DocumentComment,
): DocumentThreads {
  const { id, parentCommentId: parent, version } = saved;

  const known = data.threads
    .flatMap(({ root, replies }) => [root, ...replies])
    .find((comment) => comment.id === id);

  if (known && known.version > version) return data;

  if (parent !== null)
    return {
      ...data,
      threads: data.threads.map((thread) =>
        thread.root.id === parent
          ? {
              ...thread,
              replies: put(thread.replies, saved, (reply) => reply.id === id),
            }
          : thread,
      ),
    };

  const isOld = ({ root }: DocumentThread) => root.id === id;
  const old = data.threads.find((thread) => isOld(thread));

  return {
    ...data,
    threads: put(
      data.threads,
      { replies: [], more: false, ...old, root: saved },
      isOld,
    ),
  };
}

async function fetchThreads(
  api: ApiClient,
  reference: string,
  signal: AbortSignal,
): Promise<DocumentThreads> {
  const { items, more } = await collectPages(async (query) =>
    api.unwrap(
      api.client.GET("/api/v1/documents/{reference}/comments", {
        params: { path: { reference }, query },
        signal,
      }),
    ),
  );

  const threads = await mapWithConcurrency(
    items,
    MAX_THREAD_REPLY_CONCURRENCY,
    async (root, stop): Promise<DocumentThread> => {
      if (!root.hasReplies) return { root, replies: [], more: false };

      const ended = AbortSignal.any([signal, stop]);

      const replies = await collectPages(async (query) =>
        api.unwrap(
          api.client.GET(
            "/api/v1/documents/{reference}/comments/{commentId}/replies",
            {
              params: { path: { reference, commentId: root.id }, query },
              signal: ended,
            },
          ),
        ),
      );

      return { root, replies: replies.items, more: replies.more };
    },
  );

  return { threads, more };
}

/** Every thread on a document, oldest first, and whether the cap left any out. */
export function useDocumentThreads(documentId: string) {
  const { api, queryClient } = useServices();
  const queryKey = documentKeys.comments(documentId);

  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => fetchThreads(api, documentId, signal),
    // A link can name a comment that was written while the page was closed,
    // and nothing tells of it while there is no live connection.
    refetchOnMount: "always",
  });

  // An update stream tells of every document, but is open only for projects.
  useWatchAllProjects();
  const refreshReads = useRefreshReads();

  useOnDocumentComment((id) => {
    if (id !== null && id !== documentId) return;

    // A read under way can have many replies to go. It stops.
    void queryClient.cancelQueries({ queryKey });
    refreshReads({ queryKey });
  });

  return query;
}
