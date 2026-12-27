import { apiErrorFor } from "@/lib/api/errors.ts";
import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type {
  CataloguePageQuery,
  DocumentRevision,
  DraftTarget,
  DraftWrite,
  ProjectDocumentSummary,
} from "./types.ts";

export async function fetchProjectDocumentPage(
  api: ApiClient,
  project: string,
  query: CataloguePageQuery,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/projects/{project}/documents", {
      params: { path: { project }, query },
      ...(signal && { signal }),
    }),
  );
}

export async function fetchProjectIssueDocumentPage(
  api: ApiClient,
  reference: string,
  query: CataloguePageQuery,
  signal: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/projects/{reference}/issue-documents", {
      params: { path: { reference }, query },
      signal,
    }),
  );
}

/** Every document of a project, archived ones included, every page up to the cap. */
export async function fetchProjectDocuments(
  api: ApiClient,
  projectKey: string,
): Promise<readonly ProjectDocumentSummary[]> {
  const { items } = await collectPages(async (page) =>
    fetchProjectDocumentPage(api, projectKey, page),
  );

  return items;
}

/** One project document with its Markdown. */
export async function fetchProjectDocument(
  api: ApiClient,
  projectKey: string,
  documentId: string,
) {
  return api.unwrap(
    api.client.GET("/api/v1/projects/{project}/documents/{documentId}", {
      params: { path: { project: projectKey, documentId } },
    }),
  );
}

/**
 * `/documents/{reference}` also serves the documents of projects and
 * initiatives, by UUID and in another shape. The reads below are for issue
 * documents, so to them a document of the other kind does not exist.
 */
const notAnIssueDocument = () => apiErrorFor(404, null);

/** An issue document at its latest revision, with that revision's Markdown. */
export async function fetchDocument(api: ApiClient, reference: string) {
  const document = await api.unwrap(
    api.client.GET("/api/v1/documents/{reference}", {
      params: { path: { reference } },
    }),
  );

  if (!("reference" in document)) throw notAnIssueDocument();

  return document;
}

/** Every revision's metadata, newest first, every page up to the cap. */
export async function fetchRevisions(
  api: ApiClient,
  reference: string,
): Promise<readonly DocumentRevision[]> {
  const { items } = await collectPages(async (page) =>
    api.unwrap(
      api.client.GET("/api/v1/documents/{reference}/revisions", {
        params: {
          path: { reference },
          query: page,
        },
      }),
    ),
  );

  return items.flatMap((revision) => ("savedAt" in revision ? [] : [revision]));
}

/** One revision's snapshot; 404 when the revision does not exist. */
export async function fetchRevision(
  api: ApiClient,
  reference: string,
  number: number,
) {
  const revision = await api.unwrap(
    api.client.GET("/api/v1/documents/{reference}/revisions/{number}", {
      params: { path: { reference, number: String(number) } },
    }),
  );

  if ("savedAt" in revision) throw notAnIssueDocument();

  return revision;
}

/** The required model reviews of one revision. */
export async function fetchReviewStatus(
  api: ApiClient,
  reference: string,
  revision: number,
) {
  return api.unwrap(
    api.client.GET("/api/v1/documents/{reference}/review-status", {
      params: { path: { reference }, query: { revision: String(revision) } },
    }),
  );
}

export async function fetchApprovalStatus(
  api: ApiClient,
  reference: string,
  number: number,
  signal: AbortSignal,
) {
  return api.unwrap(
    api.client.GET(
      "/api/v1/documents/{reference}/revisions/{number}/human-approval-status",
      {
        params: { path: { reference, number: String(number) } },
        signal,
      },
    ),
  );
}

export async function fetchProjectRevisions(
  api: ApiClient,
  project: string,
  documentId: string,
  signal: AbortSignal,
) {
  const { items } = await collectPages(async (query) =>
    api.unwrap(
      api.client.GET(
        "/api/v1/projects/{project}/documents/{documentId}/revisions",
        {
          params: { path: { project, documentId }, query },
          signal,
        },
      ),
    ),
  );

  return items;
}

export async function fetchProjectRevision(
  api: ApiClient,
  project: string,
  documentId: string,
  number: number,
  signal: AbortSignal,
) {
  return api.unwrap(
    api.client.GET(
      "/api/v1/projects/{project}/documents/{documentId}/revisions/{number}",
      {
        params: { path: { project, documentId, number: String(number) } },
        signal,
      },
    ),
  );
}

export async function fetchRevisionApprovalEvidence(
  api: ApiClient,
  reference: string,
  number: number,
  signal: AbortSignal,
) {
  const { items } = await collectPages(async (query) =>
    api.unwrap(
      api.client.GET(
        "/api/v1/documents/{reference}/revisions/{number}/human-approval-evidence",
        {
          params: { path: { reference, number: String(number) }, query },
          signal,
        },
      ),
    ),
  );

  return items;
}

const draftPath =
  "/api/v1/projects/{project}/document-drafts/{kind}/{documentId}";

export async function fetchDraft(
  api: ApiClient,
  path: DraftTarget,
  signal: AbortSignal,
) {
  return api.unwrap(api.client.GET(draftPath, { params: { path }, signal }));
}

export async function writeDraft(
  api: ApiClient,
  path: DraftTarget,
  write: DraftWrite,
) {
  if (write.action === "save")
    return api.unwrap(
      api.client.PUT(draftPath, { params: { path }, body: write.body }),
    );

  return api.unwrap(
    api.client.POST(`${draftPath}/${write.action}`, {
      params: { path },
      body: write.body,
    }),
  );
}
