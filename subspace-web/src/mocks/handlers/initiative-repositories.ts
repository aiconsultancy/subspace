import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { onMockReset } from "@/mocks/state.ts";

import { bumpMockInitiativeVersion, mockInitiativeDetail } from "./admin.ts";
import {
  archivedBranch,
  checkMockInitiativeWrite,
} from "./initiative-settings.ts";
import { projects } from "./project-store.ts";

const endpoint = "*/api/v1/initiatives/:id/repositories";
const linkedRepository = "example/platform-api";
const repositoryName = /^[a-z\d-]{1,39}\/[a-z\d_.-]{1,100}$/u;

function initialRepositories() {
  return new Map([
    [initiativeIds.platform as string, new Map([[linkedRepository, false]])],
  ]);
}

let repositories = initialRepositories();

onMockReset(() => {
  repositories = initialRepositories();
});

function catalogue(id: string, version: number) {
  const items = [...(repositories.get(id) ?? [])].toSorted(([a], [b]) =>
    a.localeCompare(b),
  );

  return HttpResponse.json({
    version,
    items: items.map(([repository, fleetCheckoutEnabled]) => ({
      repository,
      fleetCheckoutEnabled,
    })),
  });
}

function changeRepository(
  id: string,
  version: unknown,
  name: unknown,
  enable: boolean | null,
) {
  const detail = checkMockInitiativeWrite(id, version, true);

  if (detail instanceof Response) return detail;

  if (archivedBranch(detail))
    return problem(409, "Unarchive the initiative branch before editing.");
  const repository = typeof name === "string" ? name.toLowerCase() : "";

  if (
    !repositoryName.test(repository) ||
    repository.endsWith("/.") ||
    repository.endsWith("/..")
  )
    return problem(400, "Invalid repository name.");

  if (
    enable === null &&
    repository === linkedRepository &&
    projects.some(
      (project) => project.key === "PLAT" && project.initiativeId === id,
    )
  )
    return problem(409, "Remove the repository from its projects first.");

  const items = repositories.get(id) ?? new Map<string, boolean>();

  if (enable === null) items.delete(repository);
  else items.set(repository, enable);
  repositories.set(id, items);
  bumpMockInitiativeVersion(id);

  return catalogue(id, detail.version + 1);
}

export const handlers = [
  http.get<{ id: string }>(
    endpoint,
    mockRoute(({ params }) => {
      const detail = mockInitiativeDetail(params.id);

      return detail
        ? catalogue(params.id, detail.version)
        : problem(404, "Initiative not found.");
    }),
  ),
  http.put<{ id: string }>(
    endpoint,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (!isRecord(body) || typeof body["fleetCheckoutEnabled"] !== "boolean")
        return problem(400, "Supply repository settings.");

      return changeRepository(
        params.id,
        body["version"],
        body["repository"],
        body["fleetCheckoutEnabled"],
      );
    }),
  ),
  http.delete<{ id: string }>(
    endpoint,
    mockRoute(({ params, request }) => {
      const { searchParams } = new URL(request.url);

      return changeRepository(
        params.id,
        Number(searchParams.get("version")),
        searchParams.get("repository"),
        null,
      );
    }),
  ),
];
