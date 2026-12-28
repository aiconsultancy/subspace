/** Commenting on a project's or an initiative's document, and following it. */
import { useServices } from "@/app/services-context.ts";
import { useSessionMutation } from "@/integrations/issues/session-mutation.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { DocumentComment, NewPassage } from "./comments.ts";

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
