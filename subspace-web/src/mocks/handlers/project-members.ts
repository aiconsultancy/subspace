import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { everyone } from "@/mocks/fixtures/people.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { projects, roles, saveProject } from "./project-store.ts";

import type { MembershipRole } from "@/integrations/admin/types.ts";

function target(id: string) {
  if (!signedInPerson().isAdmin)
    return problem(403, "Project membership requires a human administrator.");

  return (
    projects.find((project) => project.id === id) ??
    problem(404, "Project not found.")
  );
}

function change(
  id: string,
  userId: string,
  version: unknown,
  role: MembershipRole | null,
) {
  const project = target(id);

  if (project instanceof Response) return project;

  if (typeof version !== "number" || !Number.isInteger(version) || version < 1)
    return problem(400, "Send a project version.");

  if (version !== project.version)
    return problem(409, "The project version is stale.", {
      currentVersion: project.version,
    });

  if (role !== null && (project.archived || !project.initiativeId))
    return problem(409, "Choose an active project placed on an initiative.");

  const person = everyone.find(
    (item) => item.id === userId && item.kind === "human",
  );

  if (!person)
    return problem(
      400,
      "Project membership requires an active human organisation member.",
    );
  const members = roles.get(project.key) ?? new Map<string, MembershipRole>();
  let nextVersion = project.version;

  if ((members.get(userId) ?? null) !== role) {
    if (role === null) members.delete(userId);
    else members.set(userId, role);
    roles.set(project.key, members);
    nextVersion = saveProject(project, {}).version;
  }

  return HttpResponse.json({
    projectId: id,
    version: nextVersion,
    member:
      role === null ? null : { userId, displayName: person.displayName, role },
  });
}

const path = "*/api/v1/projects/:id/members";

type Params = Record<"id" | "userId", string>;

export const handlers = [
  http.get<{ id: string }>(
    path,
    mockRoute(({ params, request }) => {
      const project = target(params.id);

      if (project instanceof Response) return project;
      const url = new URL(request.url);

      if (Number(url.searchParams.get("limit")) > 100)
        return problem(400, "Use a page size from 1 to 100.");

      const items = everyone
        .flatMap(({ id: userId, displayName }) => {
          const role = roles.get(project.key)?.get(userId);

          return role ? [{ userId, displayName, role }] : [];
        })
        .toSorted((a, b) => a.userId.localeCompare(b.userId));

      const page = paginate(items, url);

      return page instanceof Response
        ? page
        : HttpResponse.json({ ...page, version: project.version });
    }),
  ),
  http.put<Params>(
    `${path}/:userId`,
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();

      if (
        !isRecord(body) ||
        (body["role"] !== "viewer" && body["role"] !== "contributor")
      )
        return problem(400, "Send a role and project version.");

      return change(params.id, params.userId, body["version"], body["role"]);
    }),
  ),
  http.delete<Params>(
    `${path}/:userId`,
    mockRoute(({ params, request }) =>
      change(
        params.id,
        params.userId,
        Number(new URL(request.url).searchParams.get("version")),
        null,
      ),
    ),
  ),
];
