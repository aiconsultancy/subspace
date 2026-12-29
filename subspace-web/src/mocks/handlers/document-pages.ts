/**
 * Changes to a project's tree of pages: creating a page, changing its parent
 * or place, and archiving it; and unarchiving a document of any home. As in
 * the API, none of these sends a live event.
 */
import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import { mockRoute, problem } from "@/mocks/http.ts";
import { canEditProject, signedInPerson } from "@/mocks/scope.ts";

import { createPage } from "./document-pages-create.ts";
import {
  archivedProject,
  fieldProblem,
  missing,
  refuseManaging,
  refuseManagingHome,
  refuseParent,
  saved,
} from "./document-pages-rules.ts";
import {
  activeChildren,
  ancestorsOf,
  pagesBelow,
  placeAmong,
  projectDocuments,
  putAt,
  readableProjectDocument,
  readableSavedDocument,
  replace,
} from "./documents-store.ts";
import { savedDocumentDetail } from "./documents.ts";

import type { FixtureHeldDocument } from "@/mocks/fixtures/document-seeds.ts";
import type { ReadableProjectDocument } from "./documents-store.ts";

function setParent(
  { document, project }: ReadableProjectDocument,
  input: Record<string, unknown>,
) {
  if (!canEditProject(project))
    return problem(403, "You do not have permission to do that.");

  if (project.archived) return archivedProject();

  if (input["version"] !== document.version)
    return problem(409, "The document version is stale.", {
      currentVersion: document.version,
    });

  if (document.archivedAt !== null)
    return problem(409, "Unarchive the document before editing.");

  const { parentId, position } = input;

  if (parentId !== null && typeof parentId !== "string")
    return fieldProblem("parentId", "Use a document UUID.");

  const refusal =
    parentId === null ? null : refuseParent(parentId, project.key, document);

  if (refusal) return refusal;

  if (parentId === document.parentId && position === undefined)
    return saved(document.id, "unchanged");

  const siblings = projectDocuments.filter(
    (item) =>
      item.projectKey === project.key &&
      item.parentId === parentId &&
      item.id !== document.id,
  );

  const index = placeAmong(siblings, position);

  if (index === null)
    return fieldProblem(
      "position",
      "Choose another document in this sibling list.",
    );

  putAt(document.id, parentId, index);

  return saved(document.id, "updated");
}

/** The answer to an archive or unarchive: the document as it is now. */
function changed(id: string) {
  const document = savedDocumentDetail(id);

  return document ? HttpResponse.json(document) : missing("reference");
}

function archive(
  { document, project }: ReadableProjectDocument,
  choice: string | null,
) {
  const refusal = refuseManaging(project);

  if (refusal) return refusal;

  if (document.archivedAt === null) {
    if (activeChildren(document.id).length > 0 && choice === null) {
      const detail =
        "This document has active children. Send children=archive or children=moveUp.";

      return problem(409, detail, { errors: { children: [detail] } });
    }

    // The archived ones among them go up too.
    if (choice === "moveUp")
      for (const { id } of projectDocuments.filter(
        ({ parentId }) => parentId === document.id,
      ))
        putAt(
          id,
          document.parentId,
          projectDocuments.findIndex((item) => item.id === document.id),
        );

    const below = choice === "archive" ? pagesBelow(document.id) : [];

    for (const { id, archivedAt } of [document, ...below])
      if (archivedAt === null)
        replace(id, {
          archivedAt: new Date().toISOString(),
          archivedBy: personOf(signedInPerson()),
        });
  }

  return changed(document.id);
}

/** Unarchives one page: below its parent while that is active, else last at the top. */
function unarchive(document: FixtureHeldDocument) {
  const refusal = refuseManagingHome(document);

  if (refusal) return refusal;

  if (document.archivedAt !== null) {
    const parent = ancestorsOf(document).at(-1);

    replace(document.id, { archivedAt: null, archivedBy: null });

    if (parent && parent.archivedAt !== null) putAt(document.id, null);
  }

  return changed(document.id);
}

export const handlers = [
  http.post(
    "*/api/v1/documents",
    mockRoute(async ({ request }) => {
      const input: unknown = await request.json().catch(() => null);

      return isRecord(input)
        ? createPage(input)
        : problem(400, "Send a document.");
    }),
  ),

  http.put<{ reference: string }>(
    "*/api/v1/documents/:reference/parent",
    mockRoute(async ({ params, request }) => {
      const input: unknown = await request.json().catch(() => null);
      const found = readableProjectDocument(params.reference);

      if (!found) return missing("reference");

      return isRecord(input)
        ? setParent(found, input)
        : problem(400, "Send a parent change.");
    }),
  ),

  http.post<{ reference: string }>(
    "*/api/v1/documents/:reference/archive",
    mockRoute(({ params, request }) => {
      const found = readableProjectDocument(params.reference);

      return found
        ? archive(found, new URL(request.url).searchParams.get("children"))
        : problem(404, "Document not found.");
    }),
  ),

  http.post<{ reference: string }>(
    "*/api/v1/documents/:reference/unarchive",
    mockRoute(({ params }) => {
      const found = readableSavedDocument(params.reference);

      return found
        ? unarchive(found.document)
        : problem(404, "Document not found.");
    }),
  ),
];
