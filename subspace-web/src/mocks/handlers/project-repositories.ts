import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { writable } from "./project-guard.ts";
import { projects, saveProject } from "./project-store.ts";

import type { Project } from "@/integrations/projects/types.ts";

export const linkedRepository = "marsh/tracker";
export const portalRepository = "marsh/portal";
export const repositoryName = /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/u;

function initialLinks() {
  return new Map<string, string[]>([
    ["PLAT", [linkedRepository]],
    ["WEB", [portalRepository]],
  ]);
}

let links = initialLinks();

onMockReset(() => {
  links = initialLinks();
});

export function hasProjectLink(id: string, repository: string) {
  return projects.some(
    (project) =>
      project.initiativeId === id &&
      links.get(project.key)?.includes(repository),
  );
}

const projectEndpoint = "*/api/v1/projects/:reference/repositories";

function projectLinks(project: Project) {
  return HttpResponse.json({
    project: project.key,
    version: project.version,
    supportsFleetCheckout: true,
    items: (links.get(project.key) ?? []).map((repository) => ({
      repository,
      githubRepositoryId: null,
      url: `https://github.com/${repository}`,
      archived: null,
      fleetCheckoutEnabled: false,
    })),
  });
}

export const handlers = [
  http.get<{ reference: string }>(
    projectEndpoint,
    mockRoute(({ params }) => {
      const project = readableProject(params.reference);

      return project
        ? projectLinks(project)
        : problem(404, "Project not found.");
    }),
  ),
  http.put<{ reference: string }>(
    projectEndpoint,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body)) return problem(400, "Supply the project settings.");
      const project = writable(params.reference, body["version"]);

      if (project instanceof Response) return project;
      const names: unknown = body["repositories"];

      if (
        !Array.isArray(names) ||
        !names.every(
          (name): name is string =>
            typeof name === "string" && repositoryName.test(name),
        )
      )
        return problem(400, "Supply valid repository names.");

      const next = [...new Set(names)].toSorted();

      if (next.length > 50)
        return problem(400, "Select up to 50 repositories.");

      if (next.join(",") === (links.get(project.key) ?? []).join(","))
        return projectLinks(project);

      links.set(project.key, next);

      return projectLinks(saveProject(project, {}));
    }),
  ),
];
