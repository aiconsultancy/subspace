/**
 * Documents (`/documents/{reference}…`), of issues by key and of projects by
 * ID, a project's lists of both kinds, and an issue's document approvals
 * (`/issues/{reference}/human-approval-status`): readable when their
 * project is, revisions newest first, review status by revision.
 */
import { HttpResponse, http } from "msw";

import { organisationId, personOf } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import {
  issueDocuments,
  projectDocuments,
  readableProjectDocument,
} from "./documents-store.ts";
import { findIssue, keyOf } from "./issues-store.ts";

import type {
  ProjectDocument,
  ProjectRevision,
  ProjectRevisionDetail,
} from "@/integrations/documents/types.ts";
import type { components } from "@/lib/api/generated/schema.d.ts";
import type { Project } from "@/integrations/projects/types.ts";
import type {
  FixtureIssueDocument,
  FixtureProjectDocument,
  FixtureRevision,
} from "@/mocks/fixtures/documents.ts";

function readableIssueDocument(reference: string) {
  const wanted = reference.toUpperCase();

  const document = issueDocuments.find(
    (item) => item.reference === wanted || item.id.toUpperCase() === wanted,
  );

  return document && findIssue(document.issueId) ? document : undefined;
}

function revisionMetadata(revision: FixtureRevision) {
  return {
    number: revision.number,
    title: revision.title,
    authorUserId: revision.author.id,
    author: personOf(revision.author),
    createdAt: revision.createdAt,
    note: revision.note,
  };
}

function latestOf(document: FixtureIssueDocument) {
  const latest = document.revisions.at(-1);

  if (!latest) throw new Error(`${document.reference} has no revisions.`);

  return latest;
}

function detail(document: FixtureIssueDocument) {
  const latest = latestOf(document);
  const first = document.revisions[0] ?? latest;

  return {
    id: document.id,
    issueId: document.issueId,
    reference: document.reference,
    type: document.type,
    subtype: document.subtype,
    documentTypeId: null,
    title: latest.title,
    revision: latest.number,
    authorUserId: latest.author.id,
    author: personOf(latest.author),
    createdAt: first.createdAt,
    updatedAt: latest.createdAt,
    archived: document.archivedAt !== null,
    archivedAt: document.archivedAt,
    content: latest.content,
  };
}

function homeOf({ id, name }: Project): ProjectDocument["home"] {
  return { kind: "project", id, name };
}

function listItem(
  document: FixtureProjectDocument,
  project: Project,
): components["schemas"]["DocumentListItem"] {
  return {
    id: document.id,
    title: document.title,
    version: document.version,
    revisionNumber: document.revisionNumber,
    lastSavedAt: document.lastSavedAt,
    lastSavedBy: document.lastSavedBy,
    archivedAt: document.archivedAt,
    documentType: document.documentType,
    parentId: document.parentId,
    childCount: document.childCount,
    home: homeOf(project),
    usedIn: {
      items: [
        {
          target: { kind: "project", id: project.id },
          label: project.name,
          archived: project.archived,
          project: null,
        },
      ],
      nextCursor: null,
      totalCount: 1,
    },
  };
}

/** Every revision of a project's document, newest first. */
function projectRevisions(
  document: FixtureProjectDocument,
): readonly ProjectRevisionDetail[] {
  const documentId = document.id;
  const saves = [document, ...document.earlier];

  const revisionId = (number: number) =>
    String(number).padStart(8, "0") + documentId.slice(8);

  const ids = saves.map((save) => revisionId(save.revisionNumber));

  return saves.map((save, index) => ({
    id: revisionId(save.revisionNumber),
    number: save.revisionNumber,
    savedAt: save.lastSavedAt,
    savedBy: save.lastSavedBy,
    isCurrent: index === 0,
    restoredFromRevisionId: null,
    restoredFromRevisionNumber: null,
    title: save.title,
    content: save.content,
    mentions: [],
    media: [],
    documentId,
    documentVersion: document.version,
    currentRevisionNumber: document.revisionNumber,
    isArchived: document.archivedAt !== null,
    olderRevisionId: ids[index + 1] ?? null,
    newerRevisionId: ids[index - 1] ?? null,
  }));
}

function savedMetadata(revision: ProjectRevisionDetail): ProjectRevision {
  return {
    id: revision.id,
    number: revision.number,
    savedAt: revision.savedAt,
    savedBy: revision.savedBy,
    isCurrent: revision.isCurrent,
    restoredFromRevisionId: revision.restoredFromRevisionId,
    restoredFromRevisionNumber: revision.restoredFromRevisionNumber,
  };
}

function includesSearch(search: string, values: readonly (string | null)[]) {
  return values.some((value) => value?.toLowerCase().includes(search));
}

export const handlers = [
  http.get<{ reference: string }>(
    "*/api/v1/projects/:reference/issue-documents",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.reference);

      if (!project) return problem(404, "Project not found.");

      const url = new URL(request.url);
      const q = url.searchParams.get("q")?.trim().toLowerCase() ?? "";

      const items = issueDocuments
        .flatMap((document) => {
          const issue = findIssue(document.issueId);

          if (issue?.projectKey !== project.key) return [];

          const { content: _content, ...row } = detail(document);
          const issueReference = keyOf(issue);

          return includesSearch(q, [
            row.title,
            row.reference,
            issueReference,
            row.type,
            row.subtype,
          ])
            ? [{ ...row, issueReference }]
            : [];
        })
        .toSorted(
          (left, right) =>
            right.createdAt.localeCompare(left.createdAt) ||
            left.id.localeCompare(right.id),
        );

      return pageResponse(items, url);
    }),
  ),
  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference/documents",
    mockRoute(({ params, request }) => {
      const issue = findIssue(params.reference);

      if (!issue) return problem(404, "Issue not found.");

      const url = new URL(request.url);
      const type = url.searchParams.get("type");
      const archives = url.searchParams.get("includeArchived") === "true";

      const items = issueDocuments
        .filter(
          (item) =>
            item.issueId === issue.id &&
            (type === null || item.type === type) &&
            (archives || item.archivedAt === null),
        )
        .map((item) => {
          const { content: _content, ...metadata } = detail(item);

          return metadata;
        });

      return pageResponse(items, url);
    }),
  ),
  http.get<{ project: string }>(
    "*/api/v1/document-references/project/:project",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.project);

      if (!project) return problem(404, "Project not found.");

      const url = new URL(request.url);
      const query = url.searchParams.get("query")?.trim().toLowerCase() ?? "";
      const byTitle = url.searchParams.get("sort") === "title";

      const items = projectDocuments
        .filter(
          (document) =>
            document.projectKey === project.key &&
            includesSearch(query, [document.title]),
        )
        .toSorted((left, right) =>
          byTitle
            ? left.title.localeCompare(right.title)
            : right.lastSavedAt.localeCompare(left.lastSavedAt),
        )
        .map((document) => listItem(document, project));

      const page = paginate(items, url, { defaultLimit: 20 });

      if (page instanceof Response) return page;

      return HttpResponse.json({
        orgId: organisationId,
        target: { kind: "project", id: project.id },
        version: 1,
        canChangeReferences: false,
        totalCount: items.length,
        ...page,
      });
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference",
    mockRoute(({ params }) => {
      const document = readableIssueDocument(params.reference);

      if (document) return HttpResponse.json(detail(document));

      const found = readableProjectDocument(params.reference);

      if (!found) return problem(404, "Document not found.");

      const { projectKey: _key, earlier: _earlier, ...body } = found.document;

      return HttpResponse.json({
        ...body,
        home: homeOf(found.project),
      } satisfies ProjectDocument);
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference/revisions",
    mockRoute(({ params, request }) => {
      const saved = readableProjectDocument(params.reference);

      const items =
        readableIssueDocument(params.reference)
          ?.revisions.toReversed()
          .map((revision) => revisionMetadata(revision)) ??
        (saved &&
          projectRevisions(saved.document).map((item) => savedMetadata(item)));

      return items
        ? pageResponse(items, new URL(request.url))
        : problem(404, "Document not found.");
    }),
  ),

  http.get<{ reference: string; number: string }>(
    "*/api/v1/documents/:reference/revisions/:number",
    mockRoute(({ params }) => {
      const document = readableIssueDocument(params.reference);
      const asked = Number(params.number);

      const revision = document?.revisions.find(
        ({ number }) => number === asked,
      );

      if (revision)
        return HttpResponse.json({
          ...revisionMetadata(revision),
          content: revision.content,
        });

      const found = readableProjectDocument(params.reference);

      const saved =
        found &&
        projectRevisions(found.document).find(({ number }) => number === asked);

      return saved
        ? HttpResponse.json(saved)
        : problem(404, "Document revision not found.");
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference/review-status",
    mockRoute(({ params, request }) => {
      const document = readableIssueDocument(params.reference);

      if (!document) return problem(404, "Document not found.");

      const asked = new URL(request.url).searchParams.get("revision");
      const number = asked === null ? latestOf(document).number : Number(asked);

      if (!document.revisions.some((item) => item.number === number))
        return problem(404, "Revision not found.");

      const requirements = document.reviews[number] ?? [];

      return HttpResponse.json({
        kind: document.type,
        revision: String(number),
        requirements,
        allMet: requirements.every((item) => item.status === "met"),
        documentId: document.id,
        documentRevision: number,
        subject: document.reference,
      });
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/issues/:reference/human-approval-status",
    mockRoute(({ params }) => {
      const issue = findIssue(params.reference);

      if (!issue)
        return problem(
          404,
          "This issue isn't available. It doesn't exist, or you don't have access to it.",
        );

      const items = issueDocuments.flatMap((document) => {
        const latest = document.revisions.at(-1);

        return document.issueId === issue.id &&
          document.archivedAt === null &&
          document.approval !== null &&
          latest
          ? [
              {
                documentId: document.id,
                documentReference: document.reference,
                documentType: document.type,
                title: latest.title,
                revision: latest.number,
                ...document.approval,
              },
            ]
          : [];
      });

      return HttpResponse.json({
        items,
        allMet: items.every((item) => item.status === "approved"),
        frontendDesignRequired: false,
      });
    }),
  ),
];
