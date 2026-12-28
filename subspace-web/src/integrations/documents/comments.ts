/** The comments on a project's or an initiative's document. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useWatchAllProjects } from "@/integrations/live/activity.ts";
import { useOnDocumentComment } from "@/integrations/live/hooks.ts";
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

async function fetchThreads(
  api: ApiClient,
  reference: string,
  signal: AbortSignal,
) {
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
  const { api } = useServices();

  const query = useQuery({
    queryKey: documentKeys.comments(documentId),
    queryFn: async ({ signal }) => fetchThreads(api, documentId, signal),
    // A link can name a comment that was written while the page was closed,
    // and nothing tells of it while there is no live connection.
    refetchOnMount: "always",
  });

  // An update stream tells of every document, but is open only for projects.
  useWatchAllProjects();
  useOnDocumentComment((id) => {
    if (id === null || id === documentId) void query.refetch();
  });

  return query;
}
