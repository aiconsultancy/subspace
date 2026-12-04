/**
 * `GET /projects/{reference}/milestones` for the issue forms. Kept in its
 * own file so a projects area that mocks the same route can replace it.
 */
import { http } from "msw";

import { milestones } from "@/mocks/fixtures/issues.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProjects } from "@/mocks/scope.ts";

export const handlers = [
  http.get(
    "*/api/v1/projects/:reference/milestones",
    mockRoute(({ params, request }) => {
      const reference = String(params["reference"]).toUpperCase();

      const project = readableProjects().find(
        (item) => item.key === reference || item.id.toUpperCase() === reference,
      );

      if (!project) return problem(404, "Project not found.");

      return paginate(
        milestones.filter((milestone) => milestone.projectId === project.id),
        new URL(request.url),
      );
    }),
  ),
];
