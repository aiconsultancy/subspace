import { apiErrorFor } from "@/lib/api/errors.ts";
import { dispositionFileName } from "@/lib/files/content-disposition.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { FileBytes } from "@/lib/files/blob-cache.ts";

/**
 * Issue files need the bearer token, so they are fetched as bytes and shown
 * through object URLs. Only the API's two issue file paths are fetched.
 */

const ISSUE_FILE = /^\/api\/v1\/issues\/(attachments|media)\/([\w-]+)$/u;

/** The bytes of an issue file and the name the API serves it under. */
export async function fetchIssueFile(
  api: ApiClient,
  url: string,
): Promise<FileBytes> {
  const [, area, id = ""] = ISSUE_FILE.exec(url) ?? [];
  const served: { headers?: Headers } = {};

  if (area === undefined) return api.fail(apiErrorFor(404, null));

  const options = { params: { path: { id } }, parseAs: "blob" } as const;

  const pending =
    area === "media"
      ? api.client.GET("/api/v1/issues/media/{id}", options)
      : api.client.GET("/api/v1/issues/attachments/{id}", options);

  const data: unknown = await api.unwrap(
    pending.then((outcome) => {
      served.headers = outcome.response.headers;

      return outcome;
    }),
  );

  // The client reads the body as a blob when asked to; anything else is a fault.
  if (!(data instanceof Blob)) return api.fail(apiErrorFor(500, null));

  return {
    blob: data,
    fileName: dispositionFileName(served.headers?.get("Content-Disposition")),
  };
}

/** A project document with its Markdown, for the viewer. */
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
