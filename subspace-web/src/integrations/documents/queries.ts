import { queryOptions, useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  fetchApprovals,
  fetchDocument,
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

import type { DraftTarget } from "./types.ts";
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
    queryFn: async () => fetchProjectDocument(api, projectKey, documentId),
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

  return useQuery(projectDocumentsQuery(api, projectKey));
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
    enabled,
  });
}

export function useDocument(reference: string) {
  const { api } = useServices();

  return useQuery(documentQuery(api, reference));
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

/** The approvals on the document's issue, by the issue's ID; null reads nothing. */
export function useApprovals(reference: string, issueId: string | null) {
  const { api } = useServices();

  return useQuery({
    queryKey: documentKeys.approvals(reference, issueId ?? ""),
    queryFn: async () => fetchApprovals(api, issueId ?? ""),
    enabled: issueId !== null,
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
      fetchProjectRevisions(api, project, documentId, signal),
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
      fetchProjectRevision(api, project, documentId, number ?? 0, signal),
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
