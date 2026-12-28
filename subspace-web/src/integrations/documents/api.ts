import { apiErrorFor } from "@/lib/api/errors.ts";
import { collectPages } from "@/lib/api/pages.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { PageQuery } from "@/lib/api/pages.ts";
import type {
  ArchivedChildren,
  CataloguePageQuery,
  DocumentListItem,
  DocumentListQuery,
  DocumentMove,
  DocumentPlace,
  DraftTarget,
  DraftWrite,
  LinkChange,
  LinkTarget,
  NewDocument,
  ProjectDocumentSummary,
} from "./types.ts";

/** One page of the documents the person can read; `q` looks in titles and text. */
export async function fetchDocumentPage(
  api: ApiClient,
  query: DocumentListQuery,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/documents", {
      params: { query },
      ...(signal && { signal }),
    }),
  );
}

/** A home's or a parent's documents in their set order, every page up to the cap. */
export async function fetchDocuments(
  api: ApiClient,
  filter: DocumentListQuery,
): Promise<readonly DocumentListItem[]> {
  const { items } = await collectPages(async (page) =>
    fetchDocumentPage(api, { ...filter, ...page, sort: "position" }),
  );

  return items;
}

export async function createDocument(api: ApiClient, body: NewDocument) {
  return api.unwrap(api.client.POST("/api/v1/documents", { body }));
}

/** Puts a page under another, or changes its place among its siblings. */
export async function moveDocument(
  api: ApiClient,
  documentId: string,
  body: DocumentMove,
) {
  return api.unwrap(
    api.client.PUT("/api/v1/documents/{reference}/parent", {
      params: { path: { reference: documentId } },
      body,
    }),
  );
}

/** Archives a page. One with child pages is refused without `children`. */
export async function archiveDocument(
  api: ApiClient,
  documentId: string,
  children?: ArchivedChildren,
) {
  return api.unwrap(
    api.client.POST("/api/v1/documents/{reference}/archive", {
      params: {
        path: { reference: documentId },
        query: { ...(children && { children }) },
      },
    }),
  );
}

/** One page of the documents linked to a project or an issue, by title; `q` looks in titles and text. */
export async function fetchLinkedDocumentPage(
  api: ApiClient,
  path: LinkTarget,
  page: CataloguePageQuery,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/document-references/{targetKind}/{targetId}", {
      params: { path, query: { ...page, sort: "title" } },
      ...(signal && { signal }),
    }),
  );
}

/** Links documents to a project or an issue, or unlinks them, in one request. */
export async function changeLinkedDocuments(
  api: ApiClient,
  path: LinkTarget,
  action: "add" | "remove",
  body: LinkChange,
) {
  return api.unwrap(
    api.client.POST(
      `/api/v1/document-references/{targetKind}/{targetId}/${action}`,
      { params: { path }, body },
    ),
  );
}

/** One page of the projects and issues that link to a document. */
export async function fetchDocumentUsePage(
  api: ApiClient,
  reference: string,
  query: PageQuery,
) {
  return api.unwrap(
    api.client.GET("/api/v1/documents/{reference}/references", {
      params: { path: { reference }, query },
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
    fetchLinkedDocumentPage(
      api,
      { targetKind: "project", targetId: projectKey },
      page,
    ),
  );

  return items;
}

/**
 * `/documents/{reference}` serves two kinds of document, each in its own
 * shape: an issue's, and by UUID also a project's or an initiative's. All but
 * `fetchDocumentPlace` read one kind, so to them a document of the other kind
 * does not exist.
 */
const otherKind = () => apiErrorFor(404, null);

async function readDocument(api: ApiClient, reference: string) {
  return api.unwrap(
    api.client.GET("/api/v1/documents/{reference}", {
      params: { path: { reference } },
    }),
  );
}

/** Every revision's metadata, newest first, every page up to the cap. */
async function readRevisions(
  api: ApiClient,
  reference: string,
  signal?: AbortSignal,
) {
  const { items } = await collectPages(async (query) =>
    api.unwrap(
      api.client.GET("/api/v1/documents/{reference}/revisions", {
        params: { path: { reference }, query },
        ...(signal && { signal }),
      }),
    ),
  );

  return items;
}

/** One revision's snapshot; 404 when the revision does not exist. */
async function readRevision(
  api: ApiClient,
  reference: string,
  number: number,
  signal?: AbortSignal,
) {
  return api.unwrap(
    api.client.GET("/api/v1/documents/{reference}/revisions/{number}", {
      params: { path: { reference, number: String(number) } },
      ...(signal && { signal }),
    }),
  );
}

/** An issue document at its latest revision, with that revision's Markdown. */
export async function fetchDocument(api: ApiClient, reference: string) {
  const document = await readDocument(api, reference);

  if ("lastSavedAt" in document) throw otherKind();

  return document;
}

/**
 * Where a document named by its ID is read. An issue's has its own page. A
 * project's or an initiative's is read in a project: its home, else one that
 * links to it, preferably one that is not archived, else null.
 */
export async function fetchDocumentPlace(
  api: ApiClient,
  id: string,
): Promise<DocumentPlace> {
  const document = await readDocument(api, id);

  if (!("lastSavedAt" in document)) return { kind: "issue", document };

  if (document.home?.kind === "project")
    return { kind: "shared", document, projectId: document.home.id };

  const { items } = await collectPages(async (query) =>
    api.unwrap(
      api.client.GET("/api/v1/documents/{reference}/references", {
        params: { path: { reference: id }, query },
      }),
    ),
  );

  const projects = items.filter(({ target }) => target.kind === "project");
  const project = projects.find(({ archived }) => !archived) ?? projects[0];

  return {
    kind: "shared",
    document,
    projectId: project?.target.id ?? null,
  };
}

export async function fetchRevisions(api: ApiClient, reference: string) {
  const revisions = await readRevisions(api, reference);

  return revisions.flatMap((revision) =>
    "savedAt" in revision ? [] : [revision],
  );
}

export async function fetchRevision(
  api: ApiClient,
  reference: string,
  number: number,
) {
  const revision = await readRevision(api, reference, number);

  if ("savedAt" in revision) throw otherKind();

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

/** One project document at its latest revision, with its Markdown. */
export async function fetchProjectDocument(api: ApiClient, documentId: string) {
  const document = await readDocument(api, documentId);

  if (!("lastSavedAt" in document)) throw otherKind();

  return document;
}

/** Unarchives one page: below its parent while that is active, else last at the top. */
export async function unarchiveDocument(api: ApiClient, documentId: string) {
  const document = await api.unwrap(
    api.client.POST("/api/v1/documents/{reference}/unarchive", {
      params: { path: { reference: documentId } },
    }),
  );

  if (!("lastSavedAt" in document)) throw otherKind();

  return document;
}

export async function fetchProjectRevisions(
  api: ApiClient,
  documentId: string,
  signal: AbortSignal,
) {
  const revisions = await readRevisions(api, documentId, signal);

  return revisions.filter((revision) => "savedAt" in revision);
}

export async function fetchProjectRevision(
  api: ApiClient,
  documentId: string,
  number: number,
  signal: AbortSignal,
) {
  const revision = await readRevision(api, documentId, number, signal);

  if (!("savedAt" in revision)) throw otherKind();

  return revision;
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
