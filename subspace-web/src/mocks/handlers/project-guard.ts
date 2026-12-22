import { problem } from "@/mocks/http.ts";
import {
  accessMode,
  canManageProject,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";

export function writable(
  reference: string,
  version: unknown,
  archiving = false,
) {
  const project = readableProject(reference);

  if (!project) return problem(404, "Project not found.");

  if (
    !canManageProject(project) ||
    (archiving && accessMode() === "scoped" && !signedInPerson().isAdmin)
  )
    return problem(
      403,
      "Project changes require the project lead or an organisation admin.",
    );

  if (project.version !== version)
    return problem(409, "The project version is stale.", {
      currentVersion: project.version,
    });

  if (project.archived && !archiving)
    return problem(409, "Unarchive the project before editing.");

  return project;
}
