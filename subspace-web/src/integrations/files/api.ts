import { apiErrorFor } from "@/lib/api/errors.ts";
import { dispositionFileName } from "@/lib/files/content-disposition.ts";

import type { ApiClient } from "@/lib/api/client.ts";
import type { FileBytes } from "@/lib/files/blob-cache.ts";

/**
 * Issue and project files need the bearer token, so they are fetched as
 * bytes and shown through object URLs. Each kind is fetched from its own
 * API route.
 */

const ISSUE_FILE = /^\/api\/v1\/issues\/(attachments|media)\/([\w-]+)$/u;

const ISSUE_EVIDENCE_IMAGE =
  /^\/api\/v1\/issues\/([\w-]+)\/evidence\/([\w-]+)\/images\/([\w-]+)$/u;

const PROJECT_ATTACHMENT =
  /^\/api\/v1\/projects\/([\w-]+)\/attachments\/([\w-]+)\/content$/u;

async function fileRequest(api: ApiClient, url: string) {
  const [, project, attachment] = PROJECT_ATTACHMENT.exec(url) ?? [];

  if (project && attachment)
    return api.client.GET(
      "/api/v1/projects/{reference}/attachments/{attachment}/content",
      {
        params: { path: { reference: project, attachment } },
        parseAs: "blob",
      },
    );

  const [, reference, evidenceId, mediaId] =
    ISSUE_EVIDENCE_IMAGE.exec(url) ?? [];

  if (reference && evidenceId && mediaId)
    return api.client.GET(
      "/api/v1/issues/{reference}/evidence/{evidenceId}/images/{mediaId}",
      {
        params: { path: { reference, evidenceId, mediaId } },
        parseAs: "blob",
      },
    );

  const [, area, id = ""] = ISSUE_FILE.exec(url) ?? [];

  if (area === undefined) return api.fail(apiErrorFor(404, null));

  const options = { params: { path: { id } }, parseAs: "blob" } as const;

  return area === "media"
    ? api.client.GET("/api/v1/issues/media/{id}", options)
    : api.client.GET("/api/v1/issues/attachments/{id}", options);
}

/** The bytes of an issue file and the name the API serves it under. */
export async function fetchIssueFile(
  api: ApiClient,
  url: string,
): Promise<FileBytes> {
  const served: { headers?: Headers } = {};

  const data: unknown = await api.unwrap(
    fileRequest(api, url).then((outcome) => {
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
