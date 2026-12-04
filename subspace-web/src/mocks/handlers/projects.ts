/** `GET /projects`, scoped to the persona's initiatives. */
import { http } from "msw";

import { mockRoute, paginate } from "@/mocks/http.ts";
import { readableProjects } from "@/mocks/scope.ts";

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

      return paginate(items, url);
    }),
  ),
];
