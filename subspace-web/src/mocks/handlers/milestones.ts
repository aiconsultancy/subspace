/**
 * `GET /projects/{reference}/milestones`, by the project's scope, with their
 * descriptions unless `includeContent=false`.
 */
import { HttpResponse, http } from "msw";

import { milestonesByProject } from "@/mocks/fixtures/milestones.ts";
import { isUuid, mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/projects/:reference/milestones",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      const url = new URL(request.url);
      const wanted = url.searchParams.get("milestoneId");
      const withContent = url.searchParams.get("includeContent") !== "false";

      if (wanted !== null && !isUuid(wanted))
        return problem(400, "The request contains invalid fields.");

      const milestones = milestonesByProject[project.key] ?? [];

      const page = paginate(
        milestones
          .filter(({ id }) => id === (wanted ?? id))
          .toSorted((a, b) => a.sortOrder - b.sortOrder),
        url,
      );

      if (page instanceof Response) return page;

      return HttpResponse.json<components["schemas"]["MilestonePage"]>({
        items: page.items.map((milestone) =>
          withContent
            ? milestone
            : { ...milestone, description: null, contentIncluded: false },
        ),
        nextCursor: page.nextCursor,
        // Of the whole project, whichever milestones the request asks for.
        totalCount: milestones.length,
        doneCount: milestones.filter(({ status }) => status === "done").length,
        today: new Date().toISOString().slice(0, 10),
        timeZone: "UTC",
      });
    }),
  ),
];
