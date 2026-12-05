/** `GET /projects` and `GET /projects/{reference}`, scoped to the persona's initiatives. */
import { HttpResponse, http } from "msw";

import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { readableProject, readableProjects } from "@/mocks/scope.ts";

export const handlers = [
  http.get(
    "*/api/v1/projects",
    mockRoute(({ request }) => {
      const url = new URL(request.url);

      const includeArchived =
        url.searchParams.get("includeArchived") === "true";

      const status = url.searchParams.get("status");

      const query = (url.searchParams.get("q") ?? "")
        .trim()
        .toLocaleLowerCase("en-GB");

      const items = readableProjects().filter(
        (project) =>
          (includeArchived || !project.archived) &&
          (status === null || project.status === status) &&
          (query === "" ||
            `${project.key} ${project.name}`
              .toLocaleLowerCase("en-GB")
              .includes(query)),
      );

      return pageResponse(items, url);
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/projects/:reference",
    mockRoute(({ params }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      return HttpResponse.json(project);
    }),
  ),
];
