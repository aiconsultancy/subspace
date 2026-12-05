/** `GET /projects/{reference}/milestones`, by the project's scope. */
import { http } from "msw";

import { milestonesByProject } from "@/mocks/fixtures/milestones.ts";
import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/projects/:reference/milestones",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      const items = (milestonesByProject[project.key] ?? []).toSorted(
        (a, b) => a.sortOrder - b.sortOrder,
      );

      return pageResponse(items, new URL(request.url));
    }),
  ),
];
