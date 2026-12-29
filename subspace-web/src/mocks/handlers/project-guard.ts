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
  operation: "edit" | "archive" | "assign" = "edit",
) {
  const project = readableProject(reference);

  if (!project) return problem(404, "Project not found.");

  if (
    operation !== "edit" &&
    accessMode() === "scoped" &&
    !signedInPerson().isAdmin
  )
    return problem(
      403,
      "This operation requires a human organisation administrator.",
    );

  if (!canManageProject(project))
    return problem(
      403,
      "Project changes require the project lead or an organisation admin.",
    );

  // Assignment checks the archive flag before the version. Other edits check it afterwards.
  if (
    project.version !== version &&
    !(operation === "assign" && project.archived)
  )
    return problem(409, "The project version is stale.", {
      currentVersion: project.version,
    });

  if (project.archived && operation !== "archive")
    return problem(409, "Unarchive the project before editing.");

  return project;
}
