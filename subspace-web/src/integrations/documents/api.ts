import type { ApiClient } from "@/lib/api/client.ts";
import type {
  DocumentRevision,
  ProjectDocumentQuery,
  ProjectDocumentSummary,
  RevisionQuery,
} from "./types.ts";

async function collectProjectDocuments(
  api: ApiClient,
  projectKey: string,
  cursor: string | undefined,
  found: readonly ProjectDocumentSummary[],
): Promise<readonly ProjectDocumentSummary[]> {
  const query: ProjectDocumentQuery = { limit: "200" };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/projects/{project}/documents", {
      params: { path: { project: projectKey }, query },
    }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null
    ? all
    : collectProjectDocuments(api, projectKey, page.nextCursor, all);
}

/** Every document of a project, every page, archived ones included. */
export async function fetchProjectDocuments(
  api: ApiClient,
  projectKey: string,
) {
  return collectProjectDocuments(api, projectKey, undefined, []);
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

/** An issue document at its latest revision, with that revision's Markdown. */
export async function fetchDocument(api: ApiClient, reference: string) {
  return api.unwrap(
    api.client.GET("/api/v1/documents/{reference}", {
      params: { path: { reference } },
    }),
  );
}

async function collectRevisions(
  api: ApiClient,
  reference: string,
  cursor: string | undefined,
  found: readonly DocumentRevision[],
): Promise<readonly DocumentRevision[]> {
  const query: RevisionQuery = { limit: "100" };

  if (cursor !== undefined) query.cursor = cursor;

  const page = await api.unwrap(
    api.client.GET("/api/v1/documents/{reference}/revisions", {
      params: { path: { reference }, query },
    }),
  );

  const all = [...found, ...page.items];

  return page.nextCursor === null
    ? all
    : collectRevisions(api, reference, page.nextCursor, all);
}

/** Every revision's metadata, newest first. */
export async function fetchRevisions(api: ApiClient, reference: string) {
  return collectRevisions(api, reference, undefined, []);
}

/** One revision's snapshot; 404 when the revision does not exist. */
export async function fetchRevision(
  api: ApiClient,
  reference: string,
  number: number,
) {
  return api.unwrap(
    api.client.GET("/api/v1/documents/{reference}/revisions/{number}", {
      params: { path: { reference, number: String(number) } },
    }),
  );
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

/** The document's issue; 404 when the reader cannot open it. */
export async function fetchDocumentIssue(api: ApiClient, issueId: string) {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}", {
      params: { path: { reference: issueId } },
    }),
  );
}

/** The approval decisions for the current revisions of an issue's documents. */
export async function fetchApprovals(api: ApiClient, issue: string) {
  return api.unwrap(
    api.client.GET("/api/v1/issues/{reference}/human-approval-status", {
      params: { path: { reference: issue } },
    }),
  );
}
