/** Comments on a project's or an initiative's document, and following it. */
import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { MAX_THREAD_REPLY_CONCURRENCY } from "@/integrations/issues/api.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";
import { useOnDocumentComment } from "@/integrations/live/hooks.ts";
import { collectPages } from "@/lib/api/pages.ts";
import { mapWithConcurrency } from "@/lib/map-with-concurrency.ts";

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

export type DocumentCommentWrite =
  | {
      readonly action: "add";
      readonly body: string;
      readonly passage: NewPassage | null;
    }
  | { readonly action: "reply"; readonly root: string; readonly body: string }
  | ({ readonly action: "edit"; readonly body: string } & CommentVersion)
  | ({ readonly action: "delete" } & CommentVersion)
  | ({
      readonly action: "resolve";
      readonly resolved: boolean;
    } & CommentVersion);

type CommentVersion = Pick<DocumentComment, "id" | "version">;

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

      const replies = await collectPages(async (query) =>
        api.unwrap(
          api.client.GET(
            "/api/v1/documents/{reference}/comments/{commentId}/replies",
            {
              params: { path: { reference, commentId: root.id }, query },
              signal: stop,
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
  });

  useOnDocumentComment((id) => {
    if (id === null || id === documentId) void query.refetch();
  });

  return query;
}

async function writeComment(
  api: ApiClient,
  reference: string,
  write: DocumentCommentWrite,
) {
  if (write.action === "add" || write.action === "reply")
    return api.unwrap(
      api.client.POST("/api/v1/documents/{reference}/comments", {
        params: { path: { reference } },
        body:
          write.action === "reply"
            ? { body: write.body, parentCommentId: write.root }
            : { body: write.body, passage: write.passage },
      }),
    );

  const { id: commentId, version } = write;
  const params = { path: { reference, commentId } };

  switch (write.action) {
    case "edit": {
      return api.unwrap(
        api.client.PUT("/api/v1/documents/{reference}/comments/{commentId}", {
          params,
          body: { version, body: write.body },
        }),
      );
    }

    case "delete": {
      return api.unwrap(
        api.client.POST(
          "/api/v1/documents/{reference}/comments/{commentId}/delete",
          { params, body: { version } },
        ),
      );
    }

    case "resolve": {
      return api.unwrap(
        api.client.PUT(
          "/api/v1/documents/{reference}/comments/{commentId}/resolution",
          { params, body: { version, resolved: write.resolved } },
        ),
      );
    }
  }
}

/**
 * A write about one document. Everything read about the document is read
 * again after it: a comment also follows the document, and a refusal means
 * that what the page shows is out of date.
 */
function useDocumentWrite<Data, Variables>(
  documentId: string,
  write: (api: ApiClient, variables: Variables) => Promise<Data>,
) {
  const { api, queryClient, sessionResets } = useServices();

  const refresh = async () =>
    queryClient.invalidateQueries({
      predicate: ({ queryKey }) => queryKey.includes(documentId),
    });

  return useSessionMutation(sessionResets, {
    networkMode: "always",
    mutationFn: async (variables: Variables) => write(api, variables),
    onSuccess: refresh,
    // The person hears of the refusal at once, not after the reads.
    onError: () => {
      void refresh();
    },
  });
}

export function useWriteDocumentComment(documentId: string) {
  return useDocumentWrite(
    documentId,
    async (api, write: DocumentCommentWrite) =>
      writeComment(api, documentId, write),
  );
}

/** Follows a document or stops following it. Anyone who can read it may. */
export function useFollowDocument(documentId: string) {
  return useDocumentWrite(documentId, async (api, subscribed: boolean) =>
    api.unwrap(
      api.client.PUT("/api/v1/documents/{reference}/subscription", {
        params: { path: { reference: documentId } },
        body: { subscribed },
      }),
    ),
  );
}
