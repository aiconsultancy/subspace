/** The rules of the mock's page tree: who may change it, and which parents fit. */
import { HttpResponse } from "msw";

import { maxDocumentLevels } from "@/integrations/documents/types.ts";
import { problem } from "@/mocks/http.ts";
import {
  canManageProject,
  initiativeAccess,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";

import {
  ancestorsOf,
  levelsFrom,
  readableProjectDocument,
} from "./documents-store.ts";
import { savedDocumentDetail } from "./documents.ts";

import type {
  FixtureHeldDocument,
  FixtureProjectDocument,
} from "@/mocks/fixtures/document-seeds.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** A 400 on one field, as the API words it. */
export function fieldProblem(field: string, message: string) {
  return problem(400, message, { errors: { [field]: [message] } });
}

/** A page that the request names but the persona cannot read. */
export function missing(field: "parentId" | "reference") {
  const detail = "Document not found.";

  return problem(404, detail, { errors: { [field]: [detail] } });
}

export const archivedProject = () =>
  problem(409, "Unarchive the project before changing documents.");

export function refuseManaging(project: Project) {
  if (!canManageProject(project))
    return problem(
      403,
      "Project documents require the project lead or an organisation admin.",
    );

  return project.archived ? archivedProject() : null;
}

/** The refusal to unarchive a document, by the rule of its home. */
export function refuseManagingHome({
  projectKey,
  initiativeId,
}: FixtureHeldDocument) {
  if (projectKey !== undefined) {
    const project = readableProject(projectKey);

    return project ? refuseManaging(project) : missing("reference");
  }

  return signedInPerson().isAdmin ||
    initiativeAccess(initiativeId)?.role === "owner"
    ? null
    : problem(
        403,
        "Initiative documents require the initiative owner or an organisation admin.",
      );
}

/** The refusal of a parent for a new page or, with `moving`, for a page and those below it. */
export function refuseParent(
  parentId: string,
  projectKey: string,
  moving?: FixtureProjectDocument,
) {
  const parent = readableProjectDocument(parentId)?.document;

  if (!parent) return missing("parentId");

  if (parent.projectKey !== projectKey)
    return fieldProblem(
      "parentId",
      "Choose a parent in the same project or initiative home.",
    );

  if (parent.archivedAt !== null)
    return fieldProblem("parentId", "Choose a parent that is active.");

  const path = [...ancestorsOf(parent), parent];

  if (path.some(({ id }) => id === moving?.id))
    return fieldProblem("parentId", "This parent would create a loop.");

  return path.length + (moving ? levelsFrom(moving.id) : 1) > maxDocumentLevels
    ? fieldProblem("parentId", "Documents can be nested up to five levels.")
    : null;
}

/** The answer to a write: the document as it is now. */
export function saved(
  id: string,
  outcome: "created" | "updated" | "unchanged",
) {
  const document = savedDocumentDetail(id);

  if (!document) return missing("reference");

  return HttpResponse.json(
    {
      document,
      outcome,
      mentionOutcome: { notified: [], notNotified: [] },
    },
    { status: outcome === "created" ? 201 : 200 },
  );
}
