/**
 * The rules of the mock's page tree: who may change it, which parents fit,
 * and a page's place among its siblings, which is its place in the store.
 */
import { HttpResponse } from "msw";

import { maxDocumentLevels } from "@/integrations/documents/types.ts";
import { isRecord } from "@/lib/is-record.ts";
import { problem } from "@/mocks/http.ts";
import { canManageProject } from "@/mocks/scope.ts";

import {
  ancestorsOf,
  projectDocuments,
  readableProjectDocument,
} from "./documents-store.ts";
import { savedDocumentDetail } from "./documents.ts";

import type { FixtureProjectDocument } from "@/mocks/fixtures/document-seeds.ts";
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

export function replace(id: string, change: Partial<FixtureProjectDocument>) {
  const index = projectDocuments.findIndex((item) => item.id === id);
  const current = projectDocuments[index];

  if (!current) throw new Error(`No document ${id}.`);

  const next = { ...current, ...change, version: current.version + 1 };

  projectDocuments[index] = next;

  return next;
}

/** Every page below a document, archived ones included. */
export function pagesBelow(id: string): FixtureProjectDocument[] {
  return projectDocuments.flatMap((item) =>
    item.parentId === id ? [item, ...pagesBelow(item.id)] : [],
  );
}

/** How many levels a page and those below it take. */
function levelsFrom(id: string): number {
  const children = projectDocuments.filter((item) => item.parentId === id);

  return 1 + Math.max(0, ...children.map((child) => levelsFrom(child.id)));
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

/** Moves a page under a parent, to the place in the store that `index` has now. */
export function putAt(id: string, parentId: string | null, index: number) {
  const moved = replace(id, { parentId });
  const from = projectDocuments.indexOf(moved);

  projectDocuments.splice(from, 1);
  projectDocuments.splice(index > from ? index - 1 : index, 0, moved);
}

/** Where a position puts a page among its new siblings, as an index in the store. */
export function placeAmong(
  siblings: FixtureProjectDocument[],
  position: unknown,
) {
  const { before, after, at } = isRecord(position) ? position : {};
  const anchor = before ?? after;
  const end = at === "first" ? siblings[0] : siblings.at(-1);

  const beside =
    anchor === undefined ? end : siblings.find((item) => item.id === anchor);

  if (!beside) return anchor === undefined ? projectDocuments.length : null;

  const first = before !== undefined || at === "first";

  return projectDocuments.indexOf(beside) + (first ? 0 : 1);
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
