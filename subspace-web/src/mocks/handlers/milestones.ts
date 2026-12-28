/**
 * `GET /projects/{reference}/milestones`, by the project's scope, with their
 * descriptions unless `includeContent=false`, and the progress of their
 * issues.
 */
import { HttpResponse, http } from "msw";

import { milestonesByProject } from "@/mocks/fixtures/milestones.ts";
import { isUuid, mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import { issueStore, stateOf } from "./issues-store.ts";

import type { Milestone } from "@/integrations/milestones/types.ts";
import type { components } from "@/lib/api/generated/schema.d.ts";

/** A milestone with its issues counted, if it has any, as the API counts them. */
function withProgress(milestone: Milestone): Milestone {
  const types = issueStore()
    .issues.filter(
      (issue) =>
        issue.milestoneId === milestone.id && issue.archivedAt === null,
    )
    .map((issue) => stateOf(issue).type);

  if (types.length === 0) return milestone;

  const count = (wanted: string) =>
    types.filter((type) => type === wanted).length;

  const canceled = count("canceled");
  const duplicate = count("duplicate");
  const total = types.length - canceled - duplicate;
  const done = count("completed");
  const issueProgress = { total, done, canceled, duplicate };

  if (done === 0 || done < total) return { ...milestone, issueProgress };

  return {
    ...milestone,
    issueProgress,
    status: "done",
    completionSource:
      milestone.completedAt === null ? "issues" : "manualAndIssues",
  };
}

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

      const milestones = (milestonesByProject[project.key] ?? []).map(
        (milestone) => withProgress(milestone),
      );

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
