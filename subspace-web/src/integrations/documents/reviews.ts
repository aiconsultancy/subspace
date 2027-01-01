import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import {
  useOnDocumentChange,
  useRefreshReads,
} from "@/integrations/live/hooks.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";

import { documentKeys } from "./keys.ts";
import { treeRefreshMs } from "./tree.ts";
import { draftDenied } from "./queries.ts";
import { useDocumentWrite } from "./writes.ts";

import type {
  DecideReview,
  DocumentHome,
  ProjectDocument,
  RequestReview,
  SaveReviewDraft,
  SetReviewPolicy,
} from "./types.ts";

const requests = "/api/v1/documents/{reference}/review-requests";

/** A shared draft is visible to contributors only. Drop it on refusal. */
export function useDocumentReview(document: ProjectDocument | undefined) {
  const { api } = useServices();
  const { me } = useIdentity();
  const reference = document?.id ?? "";
  const reviewKey = documentKeys.reviewAtHome(reference, document?.home);

  const enabled =
    document !== undefined &&
    document.home !== null &&
    document.archivedAt === null &&
    me.features.includes("documentReviews");

  const query = useQuery({
    queryKey: reviewKey,
    // Only publication is a live event. Drafts and policies follow the tree refresh.
    refetchInterval: treeRefreshMs,
    enabled,
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async ({ client, queryKey, signal }) => {
      try {
        return await api.unwrap(
          api.client.GET(requests, { params: { path: { reference } }, signal }),
        );
      } catch (error) {
        if (!signal.aborted && draftDenied(error))
          client
            .getQueryCache()
            .find({ queryKey })
            ?.setState({ data: undefined, dataUpdatedAt: 0 });
        throw error;
      }
    },
  });

  const refreshReads = useRefreshReads();

  useOnDocumentChange((id) => {
    if (enabled && (id === null || id === reference))
      refreshReads({ queryKey: reviewKey });
  });

  return {
    query,
    state: enabled ? query.data : undefined,
    failed: enabled && query.isError && !draftDenied(query.error),
  };
}

/** The document's review read includes the current policy of its home. */
export function useSetReviewPolicy({
  kind: homeKind,
  id: homeId,
}: NonNullable<DocumentHome>) {
  return useDocumentWrite(
    { keys: [documentKeys.allReviews] },
    async (api, body: SetReviewPolicy) =>
      api.unwrap(
        api.client.PUT("/api/v1/document-review-policies/{homeKind}/{homeId}", {
          params: { path: { homeKind, homeId } },
          body,
        }),
      ),
  );
}

export function useSaveReviewDraft(reference: string) {
  return useDocumentWrite(
    {
      keys: [documentKeys.sharedReview(reference)],
      later: [projectKeys.perProject, documentKeys.place(reference)],
    },
    async (api, body: SaveReviewDraft) =>
      api.unwrap(
        api.client.POST("/api/v1/documents/{reference}/drafts", {
          params: { path: { reference } },
          body,
        }),
      ),
  );
}

export function useReviewDecision(reference: string) {
  const params = { path: { reference } };

  return useDocumentWrite(
    {
      keys: [documentKeys.sharedReview(reference)],
      later: [
        projectKeys.perProject,
        documentKeys.allPlaces,
        documentKeys.favourites,
      ],
    },
    async (api, body: RequestReview | DecideReview) =>
      "decision" in body
        ? api.unwrap(
            api.client.POST(
              "/api/v1/documents/{reference}/review-requests/verdicts",
              { params, body },
            ),
          )
        : api.unwrap(api.client.POST(requests, { params, body })),
  );
}
