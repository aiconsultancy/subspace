import { queryOptions, skipToken, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import {
  useOnDocumentChange,
  useRefreshReads,
} from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  fetchApprovalStatus,
  fetchDocument,
  fetchDocumentPlace,
  fetchDraft,
  fetchProjectDocument,
  fetchProjectDocuments,
  fetchProjectRevision,
  fetchProjectRevisions,
  fetchReviewStatus,
  fetchRevision,
  fetchRevisionApprovalEvidence,
  fetchRevisions,
} from "./api.ts";
import { documentKeys } from "./keys.ts";
import { treeRefreshMs } from "./tree.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { DraftTarget, ProjectDocument } from "./types.ts";
import type { ApiClient } from "@/lib/api/client.ts";

export function projectDocumentsQuery(api: ApiClient, projectKey: string) {
  return queryOptions({
    queryKey: documentKeys.projectList(projectKey),
    queryFn: async () => fetchProjectDocuments(api, projectKey),
  });
}

export function projectDocumentQuery(
  api: ApiClient,
  projectKey: string,
  documentId: string,
) {
  return queryOptions({
    queryKey: documentKeys.projectDocument(projectKey, documentId),
    queryFn: async () => fetchProjectDocument(api, documentId),
  });
}

export function documentQuery(api: ApiClient, reference: string) {
  return queryOptions({
    queryKey: documentKeys.latest(reference),
    queryFn: async () => fetchDocument(api, reference),
  });
}

export function useProjectDocuments(projectKey: string) {
  const { api } = useServices();

  return useQuery({
    ...projectDocumentsQuery(api, projectKey),
    refetchInterval: treeRefreshMs,
  });
}

/** One project document; pass `enabled: false` to wait (the viewer opens it on demand). */
export function useProjectDocument(
  projectKey: string,
  documentId: string,
  enabled = true,
) {
  const { api } = useServices();

  return useQuery({
    ...projectDocumentQuery(api, projectKey, documentId),
    refetchInterval: treeRefreshMs,
    enabled,
  });
}

export function useDocument(reference: string) {
  const { api } = useServices();

  return useQuery(documentQuery(api, reference));
}

/**
 * Where to read the document with this ID. An issue's document is handed to its own page's read, which refreshes it from
 * then on, so that it is not read twice.
 */
export function documentPlaceQuery(api: ApiClient, id: string) {
  return queryOptions({
    queryKey: documentKeys.place(id),
    queryFn: async ({ client, signal }) => {
      const place = await fetchDocumentPlace(api, id);

      // An access change stops this read; its answer must not be kept.
      if (place.kind === "issue" && !signal.aborted)
        client.setQueryData(documentKeys.latest(id), place.document);

      return place;
    },
  });
}

/** Where to read this document, kept current; pass `byId: false` for a key. */
export function useDocumentPlace(id: string, byId: boolean) {
  const { api } = useServices();

  const query = useQuery({
    ...documentPlaceQuery(api, id),
    refetchInterval: treeRefreshMs,
    enabled: ({ state }) => byId && state.data?.kind !== "issue",
  });

  const refreshReads = useRefreshReads();

  useOnDocumentChange((changed) => {
    if (changed === null || changed === query.data?.document.id)
      refreshReads({ queryKey: documentKeys.place(id), exact: true });
  });

  return query;
}

/** Hands a document just read to its project page, unless that has a newer copy. */
export function keepProjectDocument(
  queryClient: QueryClient,
  projectKey: string,
  document: ProjectDocument,
  readAt: number,
) {
  const queryKey = documentKeys.projectDocument(projectKey, document.id);
  const kept = queryClient.getQueryState(queryKey)?.dataUpdatedAt ?? 0;

  if (kept < readAt)
    queryClient.setQueryData(queryKey, document, { updatedAt: readAt });
}

export function useRevisions(reference: string, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.revisions(reference),
    queryFn: async () => fetchRevisions(api, reference),
    enabled,
  });
}

/** An older revision's snapshot; null `number` reads nothing. */
export function useRevision(reference: string, number: number | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.revision(reference, number ?? 0),
    queryFn: async () => fetchRevision(api, reference, number ?? 0),
    enabled: number !== null,
  });
}

export function useReviewStatus(reference: string, revision: number | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.review(reference, revision ?? 0),
    queryFn: async () => fetchReviewStatus(api, reference, revision ?? 0),
    enabled: revision !== null,
  });
}

export function useApprovalStatus(reference: string, number: number | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.approvalStatus(reference, number),
    queryFn:
      number === null
        ? skipToken
        : async ({ signal }) =>
            fetchApprovalStatus(api, reference, number, signal),
  });
}

export function useProjectRevisions(
  project: string,
  documentId: string,
  enabled: boolean,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: [
      ...documentKeys.projectDocument(project, documentId),
      "revisions",
    ],
    queryFn: async ({ signal }) =>
      fetchProjectRevisions(api, documentId, signal),
    enabled,
  });
}

export function useProjectRevision(
  project: string,
  documentId: string,
  number: number | null,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: [
      ...documentKeys.projectDocument(project, documentId),
      "revision",
      number,
    ],
    queryFn: async ({ signal }) =>
      fetchProjectRevision(api, documentId, number ?? 0, signal),
    enabled: number !== null,
  });
}

export function useRevisionApprovalEvidence(
  reference: string,
  number: number | null,
) {
  const { api } = useServices();

  return useQuery({
    queryKey: [...documentKeys.approvalEvidence(reference), number],
    queryFn: async ({ signal }) =>
      fetchRevisionApprovalEvidence(api, reference, number ?? 0, signal),
    enabled: number !== null,
  });
}

export function draftDenied(error: unknown) {
  return isApiError(error) && [401, 403, 404, 410].includes(error.status);
}

/** Private to this session. Recheck the token when returning from another tab. */
export function useDraft(path: DraftTarget, enabled: boolean) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.draft(path),
    queryFn: async ({ client, queryKey, signal }) => {
      try {
        return await fetchDraft(api, path, signal);
      } catch (error) {
        // A subsequent network failure must never reveal an earlier, refused draft.
        if (!signal.aborted && draftDenied(error))
          client
            .getQueryCache()
            .find({ queryKey })
            ?.setState({ data: undefined, dataUpdatedAt: 0 });
        throw error;
      }
    },
    enabled,
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
}
