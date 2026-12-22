import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { readableProject, signedInPerson } from "@/mocks/scope.ts";

import { liveChange } from "./issues-rules.ts";
import { issueStore, recordActivity } from "./issues-store.ts";
import { writable } from "./project-settings.ts";
import { saveProject } from "./project-store.ts";

import type { Project } from "@/integrations/projects/types.ts";

const path = "*/api/v1/projects/:reference/estimate-scale";

type Params = Record<"reference", string>;

type Scale = Project["estimateScale"];

const points: Record<Scale, readonly number[]> = {
  notUsed: [],
  fibonacci: [1, 2, 3, 5, 8],
  exponential: [1, 2, 4, 8, 16],
  linear: [1, 2, 3, 4, 5],
  tShirt: [1, 2, 3, 5, 8],
};

function isScale(value: unknown): value is Scale {
  return typeof value === "string" && Object.hasOwn(points, value);
}

// As in the API, use the larger point to break ties and keep estimates when turned off.
function preview(key: string, scale: Scale) {
  const issues = issueStore().issues.filter(
    (issue) => issue.projectKey === key && issue.estimate !== null,
  );

  const changes = new Map<
    number,
    { from: number; to: number; issues: number }
  >();

  for (const { estimate: from } of issues) {
    if (from === null) continue;

    const to = points[scale].toSorted(
      (a, b) => Math.abs(a - from) - Math.abs(b - from) || b - a,
    )[0];

    if (to === undefined || to === from) continue;
    changes.set(from, {
      from,
      to,
      issues: (changes.get(from)?.issues ?? 0) + 1,
    });
  }

  return {
    scale,
    issuesWithEstimate: issues.length,
    mappings: [...changes.values()].toSorted((a, b) => a.from - b.from),
  };
}

function apply(project: Project, scale: Scale) {
  if (project.estimateScale === scale)
    return { project, changes: { issuesMapped: 0 } };
  const { mappings } = preview(project.key, scale);
  let issuesMapped = 0;

  for (const issue of issueStore().issues) {
    if (issue.projectKey !== project.key) continue;
    const change = mappings.find(({ from }) => from === issue.estimate);

    if (!change) continue;
    issue.estimate = change.to;
    issue.version += 1;
    issue.updatedAt = new Date().toISOString();
    recordActivity(issue, "issue.changed", signedInPerson().id, {
      fields: ["estimate"],
      previous: change.from,
      estimate: change.to,
    });
    liveChange(issue, "issue.changed");
    issuesMapped += 1;
  }

  return {
    project: saveProject(project, { estimateScale: scale }),
    changes: { issuesMapped },
  };
}

export const handlers = [
  http.get(
    `${path}/preview`,
    mockRoute<Params>(({ request, params }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");
      const scale = new URL(request.url).searchParams.get("scale");

      if (!isScale(scale)) return problem(400, "Choose an estimate scale.");

      return HttpResponse.json(preview(project.key, scale));
    }),
  ),
  http.put(
    path,
    mockRoute<Params>(async ({ request, params }) => {
      const body: unknown = await request.json();

      if (
        !isRecord(body) ||
        !isScale(body["scale"]) ||
        typeof body["version"] !== "number"
      )
        return problem(400, "Choose an estimate scale and project version.");

      const project = writable(params.reference, body["version"]);

      if (project instanceof Response) return project;

      return HttpResponse.json(apply(project, body["scale"]));
    }),
  ),
];
