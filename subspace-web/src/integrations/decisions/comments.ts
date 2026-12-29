import { useMutation, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { collectPages } from "@/lib/api/pages.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

export type DecisionComment = components["schemas"]["DecisionComment"];

export type DecisionCommentWrite =
  | { readonly action: "add"; readonly body: string; readonly parent?: string }
  | {
      readonly action: "edit";
      readonly comment: DecisionComment;
      readonly body: string;
    }
  | { readonly action: "delete"; readonly comment: DecisionComment };

export const decisionCommentKey = (id: string) =>
  ["decisions", "comments", id] as const;

/** Decision roots or one thread's replies, through the same bounded paging reader. */
export function useDecisionComments(
  id: string,
  root: string | null,
  enabled: boolean,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: [...decisionCommentKey(id), root],
    enabled,
    queryFn: async ({ signal }) =>
      collectPages(async (query) => {
        if (root === null)
          return api.unwrap(
            api.client.GET("/api/v1/decisions/{id}/comments", {
              params: { path: { id }, query },
              signal,
            }),
          );

        return api.unwrap(
          api.client.GET("/api/v1/decisions/{id}/comments/{root}/replies", {
            params: { path: { id, root }, query },
            signal,
          }),
        );
      }),
  });
}

/** The linked comment identifies which reply thread to expand. */
export function useDecisionComment(id: string, commentId: string | undefined) {
  const { api } = useServices();

  return useQuery({
    queryKey: [...decisionCommentKey(id), "item", commentId],
    enabled: commentId !== undefined,
    queryFn: async ({ signal }) =>
      api.unwrap(
        api.client.GET("/api/v1/decisions/{id}/comments/{commentId}", {
          params: { path: { id, commentId: commentId ?? "" } },
          signal,
        }),
      ),
  });
}

export function useWriteDecisionComment(id: string) {
  const { api, queryClient } = useServices();

  const refresh = async () =>
    queryClient.invalidateQueries({ queryKey: decisionCommentKey(id) });

  return useMutation({
    // Without a network it fails, and gives the text back.
    networkMode: "always",
    mutationFn: async (change: DecisionCommentWrite) => {
      if (change.action === "add") {
        const body: { body: string; parentCommentId?: string } = {
          body: change.body,
        };

        if (change.parent !== undefined) body.parentCommentId = change.parent;

        return api.unwrap(
          api.client.POST("/api/v1/decisions/{id}/comments", {
            params: { path: { id } },
            body,
          }),
        );
      }

      const path = { id, commentId: change.comment.id };
      const { version } = change.comment;

      if (change.action === "edit")
        return api.unwrap(
          api.client.PUT("/api/v1/decisions/{id}/comments/{commentId}", {
            params: { path },
            body: { version, body: change.body },
          }),
        );

      return api.unwrap(
        api.client.POST("/api/v1/decisions/{id}/comments/{commentId}/delete", {
          params: { path },
          body: { version },
        }),
      );
    },
    onSuccess: refresh,
    // The text comes back at once, not after the reads.
    onError: () => {
      void refresh();
    },
  });
}
