/**
 * `GET /issues/attachments/{id}` and `GET /issues/media/{id}`: the sample
 * files' bytes, typed and named as the API serves them, for personas who
 * can read the file's project.
 */
import { HttpResponse, http } from "msw";

import { sampleFiles } from "@/mocks/fixtures/files.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { canReadProject } from "@/mocks/scope.ts";

function fileRoute(imageOnly = false) {
  return mockRoute<{ id: string }>(async ({ params }) => {
    const file = sampleFiles.find(
      (candidate) =>
        candidate.id === params.id &&
        (!imageOnly || candidate.area === "media"),
    );

    if (file === undefined || !canReadProject(file.projectKey))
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
