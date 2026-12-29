/**
 * Lists of project and initiative documents, and the links to them from
 * projects and issues: the documents of a home, below a parent or that a
 * search finds (`GET /documents`), those a project or an issue links to, linking and unlinking an issue's, and where a document is used. A
 * person sees only the documents whose home they can open.
 */
import { HttpResponse, http } from "msw";

import { documentLinkLimit } from "@/integrations/documents/types.ts";
import { isRecord } from "@/lib/is-record.ts";
import { organisationId } from "@/mocks/fixtures/people.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import {
  changeLinks,
  linkedDocumentIds,
  listItem,
  usesOf,
} from "./document-links-store.ts";
import {
  isLinkedToProject,
  readableSavedDocument,
  savedDocuments,
  snippetOf,
} from "./documents-store.ts";
import { canEdit, findIssue } from "./issues-store.ts";

import type {
  DocumentListItem,
  DocumentUse,
} from "@/integrations/documents/types.ts";
import type { FixtureHeldDocument } from "@/mocks/fixtures/document-seeds.ts";

import type { IssueRecord } from "./issues-store.ts";

function searchText(url: URL, name: "q" | "query") {
  return url.searchParams.get(name)?.trim().toLowerCase() ?? "";
}

function contains(text: string, search: string) {
  return text.toLowerCase().includes(search);
}

/** Whether a document's title or text has what `q` looks for. */
function matches({ title, content }: FixtureHeldDocument, q: string) {
  return contains(title, q) || contains(content, q);
}

/** As the API sorts: in their set order, which is the store's, by title, or the newest save first. */
function inOrder(items: readonly DocumentListItem[], url: URL) {
  const sort = url.searchParams.get("sort");

  if (sort === "position") return items;

  return items.toSorted((left, right) =>
    sort === "title"
      ? left.title.localeCompare(right.title)
      : right.lastSavedAt.localeCompare(left.lastSavedAt),
  );
}

function canChange(issue: IssueRecord) {
  return canEdit(issue.projectKey) && issue.archivedAt === null;
}

/** The IDs asked for, or null when they are not 1 to 50 different ones. */
function documentIds(input: Readonly<Record<string, unknown>>) {
  const ids = input["documentIds"];

  return Array.isArray(ids) &&
    ids.length > 0 &&
    ids.length <= documentLinkLimit &&
    new Set(ids).size === ids.length &&
    ids.every((id) => typeof id === "string")
    ? ids
    : null;
}

/** Why the change is refused, or null, in the API's order. */
function changeProblem(
  issue: IssueRecord,
  version: unknown,
  ids: readonly string[],
  linking: boolean,
) {
  if (!canEdit(issue.projectKey))
    return problem(403, "You do not have permission to do that.");

  if (!canChange(issue))
    return problem(409, "Unarchive the issue and project before editing.");

  if (version !== issue.version)
    return problem(409, "The issue version is stale.", {
      currentVersion: issue.version,
    });

  const found = ids.map((id) => readableSavedDocument(id)?.document);

  if (found.includes(undefined))
    return problem(404, "A document was not found.");

  if (linking && found.some((document) => document?.archivedAt))
    return problem(400, "The document contains invalid fields.", {
      errors: { documentIds: ["Unarchive a document before linking it."] },
    });

  return null;
}

function change(linking: boolean) {
  return mockRoute<{ issue: string }>(async ({ params, request }) => {
    const issue = findIssue(params.issue);

    if (!issue) return problem(404, "Issue not found.");

    const input: unknown = await request.json().catch(() => null);
    const ids = isRecord(input) ? documentIds(input) : null;

    if (!isRecord(input) || ids === null)
      return problem(400, "The document contains invalid fields.", {
        errors: { documentIds: ["Choose 1 to 50 different documents."] },
      });

    const refused = changeProblem(issue, input["version"], ids, linking);

    if (refused) return refused;

    const changed = changeLinks(issue, ids, linking);

    return HttpResponse.json({
      orgId: organisationId,
      target: { kind: "issue", id: issue.id },
      version: issue.version,
      outcome: changed ? "updated" : "unchanged",
    });
  });
}

/** A page of a list that also tells its whole length. */
function countedPage(
  items: readonly unknown[],
  url: URL,
  defaultLimit: number,
  more: Readonly<Record<string, unknown>> = {},
) {
  const page = paginate(items, url, { defaultLimit });

  return page instanceof Response
    ? page
    : HttpResponse.json({ ...more, ...page, totalCount: items.length });
}

/** The project or issue that links to the listed documents. */
interface LinkHost {
  readonly target: DocumentUse["target"];
  readonly version: number;
  readonly canChangeReferences: boolean;
}

/**
 * The documents a project or an issue links to, by the API's one rule for
 * both: `q` searches titles and text, otherwise `query` searches titles.
 */
function linkedPage(
  url: URL,
  host: LinkHost,
  isLinked: (document: FixtureHeldDocument) => boolean,
) {
  const q = searchText(url, "q");
  const query = searchText(url, "query");

  const items = savedDocuments()
    .filter(
      (document) =>
        isLinked(document) &&
        (q === "" ? contains(document.title, query) : matches(document, q)),
    )
    .flatMap((document) => listItem(document) ?? []);

  return countedPage(inOrder(items, url), url, 20, {
    orgId: organisationId,
    ...host,
  });
}

export const handlers = [
  http.get(
    "*/api/v1/documents",
    mockRoute(({ request }) => {
      const url = new URL(request.url);
      const q = searchText(url, "q");
      const homeId = url.searchParams.get("homeId");
      const parentId = url.searchParams.get("parentId");
      const archived = url.searchParams.get("includeArchived") === "true";

      const items = savedDocuments().flatMap((document) => {
        const item = listItem(document);

        return item &&
          (archived || item.archivedAt === null) &&
          (homeId === null || item.home?.id === homeId) &&
          (parentId === null || (item.parentId ?? "none") === parentId) &&
          matches(document, q)
          ? [
              {
                ...item,
                snippet: q === "" ? null : snippetOf(document.content, q),
              },
            ]
          : [];
      });

      return countedPage(inOrder(items, url), url, 25);
    }),
  ),

  http.get<{ project: string }>(
    "*/api/v1/document-references/project/:project",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.project);

      if (!project) return problem(404, "Project not found.");

      return linkedPage(
        new URL(request.url),
        {
          target: { kind: "project", id: project.id },
          version: 1,
          canChangeReferences: false,
        },
        (document) => isLinkedToProject(document, project.key),
      );
    }),
  ),

  http.get<{ issue: string }>(
    "*/api/v1/document-references/issue/:issue",
    mockRoute(({ params, request }) => {
      const issue = findIssue(params.issue);

      if (!issue) return problem(404, "Issue not found.");

      const linked = linkedDocumentIds(issue);

      return linkedPage(
        new URL(request.url),
        {
          target: { kind: "issue", id: issue.id },
          version: issue.version,
          canChangeReferences: canChange(issue),
        },
        ({ id }) => linked.includes(id),
      );
    }),
  ),

  http.post("*/api/v1/document-references/issue/:issue/add", change(true)),
  http.post("*/api/v1/document-references/issue/:issue/remove", change(false)),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference/references",
    mockRoute(({ params, request }) => {
      const found = readableSavedDocument(params.reference);

      return found
        ? countedPage(usesOf(found.document), new URL(request.url), 25)
        : problem(404, "Document not found.");
    }),
  ),
];
