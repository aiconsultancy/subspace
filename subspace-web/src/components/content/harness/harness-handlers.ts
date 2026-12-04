/**
 * The gallery's own mock route: project documents by id, which the
 * Projects area serves in the app's mock.
 */
import { HttpResponse, http } from "msw";

import { sampleProjectDocument } from "@/mocks/fixtures/files-refs.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { canReadProject } from "@/mocks/scope.ts";

export const galleryHandlers = [
  http.get(
    "*/api/v1/projects/:project/documents/:documentId",
    mockRoute<{ project: string; documentId: string }>(({ params }) => {
      const document = canReadProject(params.project)
        ? sampleProjectDocument(params.project.toUpperCase(), params.documentId)
        : null;

      return document === null
        ? problem(404, "The document was not found.")
        : HttpResponse.json(document);
    }),
  ),
];
