/**
 * `GET /issues/attachments/{id}` and `GET /issues/media/{id}`: the bytes
 * of the sample files and of files added in this session, typed and named
 * as the API serves them, for personas who can read the file's project.
 * Removed files are not served.
 */
import { HttpResponse, http } from "msw";

import { sampleFiles } from "@/mocks/fixtures/files.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { canReadProject } from "@/mocks/scope.ts";

import { addedFile, isRemoved } from "./issues-files.ts";
import { issueById } from "./issues-store.ts";

/** A file added in this session, as `fileRoute` serves it. */
function added(id: string) {
  const file = addedFile(id);
  const issue = issueById(file?.issueId ?? null);

  return file && issue
    ? {
        projectKey: issue.projectKey,
        fileName: file.attachment.fileName,
        contentType: file.attachment.contentType,
        bytes: () => file.bytes,
      }
    : undefined;
}

function fileRoute(imageOnly = false) {
  return mockRoute<{ id: string }>(async ({ params }) => {
    const file =
      sampleFiles.find(
        (candidate) =>
          candidate.id === params.id &&
          (!imageOnly || candidate.area === "media"),
      ) ?? (imageOnly ? undefined : added(params.id));

    if (
      file === undefined ||
      isRemoved(params.id) ||
      !canReadProject(file.projectKey)
    )
      return problem(404, "The file was not found.");

    const bytes = await file.bytes();

    return new HttpResponse(bytes.slice().buffer, {
      headers: {
        "Content-Type": file.contentType,
        "Content-Length": String(bytes.length),
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}

export const handlers = [
  http.get("*/api/v1/issues/attachments/:id", fileRoute()),
  http.get("*/api/v1/issues/media/:id", fileRoute(true)),
];
