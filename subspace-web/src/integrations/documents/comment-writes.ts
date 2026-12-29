/** Commenting on a project's or an initiative's document, and following it. */
import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import { withComment } from "./comments.ts";
import { documentKeys } from "./keys.ts";

import type { Query } from "@tanstack/react-query";
import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DocumentComment,
  DocumentThreads,
  NewPassage,
} from "./comments.ts";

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
 * Everything read about a document is read again after a write about it: a
 * comment also follows the document, and a refusal means that what the page
 * shows is out of date.
 */
function useRefreshDocument(documentId: string) {
  const { queryClient } = useServices();

  return async () => {
    const about = {
      predicate: ({ queryKey }: Pick<Query, "queryKey">) =>
        queryKey.includes(documentId),
    };

    // Else a first read that began before the write goes on, and may answer
    // without it. A read with nothing on the page, such as the inbox's, stays.
    await queryClient.cancelQueries({ ...about, type: "active" });
    await queryClient.invalidateQueries(about);
  };
}

/**
 * Writes a comment on a document. It is done as soon as the API has answered,
 * and the threads have the comment by then: a person whose network goes away
 * during the reads after it can write on.
 */
export function useWriteDocumentComment(documentId: string) {
  const { api, queryClient, sessionResets } = useServices();
  const refresh = useRefreshDocument(documentId);

  return useSessionMutation(sessionResets, {
    networkMode: "always",
    mutationFn: async (write: DocumentCommentWrite) =>
      writeComment(api, documentId, write),
    onSuccess: (saved) => {
      queryClient.setQueryData<DocumentThreads>(
        documentKeys.comments(documentId),
        (threads) => threads && withComment(threads, saved),
      );
      void refresh();
    },
    onError: () => {
      void refresh();
    },
  });
}

/** Follows a document or stops following it. Anyone who can read it may. */
export function useFollowDocument(documentId: string) {
  const { api, sessionResets } = useServices();
  const refresh = useRefreshDocument(documentId);

  return useSessionMutation(sessionResets, {
    networkMode: "always",
    mutationFn: async (subscribed: boolean) =>
      api.unwrap(
        api.client.PUT("/api/v1/documents/{reference}/subscription", {
          params: { path: { reference: documentId } },
          body: { subscribed },
        }),
      ),
    onSuccess: refresh,
    // The person hears of the refusal at once, not after the reads.
    onError: () => {
      void refresh();
    },
  });
}
