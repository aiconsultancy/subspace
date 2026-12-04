/** `GET /projects/{reference}/updates`, newest first, text only on request. */
import { http } from "msw";

import { updatesByProject } from "@/mocks/fixtures/project-updates.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";

import { readableProject } from "./project-pages.ts";

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/projects/:reference/updates",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      const url = new URL(request.url);
      const withContent = url.searchParams.get("includeContent") === "true";

      const items = (updatesByProject[project.key] ?? []).map((update) =>
        withContent
          ? update
          : { ...update, body: null, contentIncluded: false },
      );

      return paginate(items, url);
    }),
  ),
];
