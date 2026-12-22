/**
 * Project documents (`/projects/{project}/documents…`), issue documents
 * (`/documents/{reference}…`) and an issue's document approvals
 * (`/issues/{reference}/human-approval-status`): readable when their
 * project is, revisions newest first, review status by revision.
 */
import { HttpResponse, http } from "msw";

import {
  issueDocuments,
  projectDocuments,
} from "@/mocks/fixtures/documents.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import { mockRoute, pageResponse, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import { findIssue, keyOf } from "./issues-store.ts";

import type {
  FixtureIssueDocument,
  FixtureRevision,
} from "@/mocks/fixtures/documents.ts";

function readableDocument(reference: string) {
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
    "*/api/v1/projects/:project/documents",
    mockRoute(({ params, request }) => {
      const project = readableProject(params.project);

      if (!project) return problem(404, "Project not found.");

      const url = new URL(request.url);
      const q = url.searchParams.get("q")?.trim().toLowerCase() ?? "";

      const items = projectDocuments
        .filter(
          (document) =>
            document.projectKey === project.key &&
            includesSearch(q, [document.title]),
        )
        .map(({ projectKey: _key, content: _content, ...summary }) => summary);

      const page = paginate(items, url);

      if (page instanceof Response) return page;

      return HttpResponse.json({
        version: 1,
        canChangeReferences: false,
        canCreate: false,
        ...page,
      });
    }),
  ),

  http.get<{ project: string; documentId: string }>(
    "*/api/v1/projects/:project/documents/:documentId",
    mockRoute(({ params }) => {
      const project = readableProject(params.project);

      const document = projectDocuments.find(
        (item) =>
          item.id === params.documentId && item.projectKey === project?.key,
      );

      if (!document) return problem(404, "Document not found.");

      const { projectKey: _key, ...body } = document;

      return HttpResponse.json(body);
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference",
    mockRoute(({ params }) => {
      const document = readableDocument(params.reference);

      if (!document) return problem(404, "Document not found.");

      return HttpResponse.json(detail(document));
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference/revisions",
    mockRoute(({ params, request }) => {
      const document = readableDocument(params.reference);

      if (!document) return problem(404, "Document not found.");

      const items = document.revisions
        .toReversed()
        .map((revision) => revisionMetadata(revision));

      return pageResponse(items, new URL(request.url));
    }),
  ),

  http.get<{ reference: string; number: string }>(
    "*/api/v1/documents/:reference/revisions/:number",
    mockRoute(({ params }) => {
      const document = readableDocument(params.reference);

      const revision = document?.revisions.find(
        (item) => String(item.number) === params.number,
      );

      if (!revision) return problem(404, "Revision not found.");

      return HttpResponse.json({
        ...revisionMetadata(revision),
        content: revision.content,
      });
    }),
  ),

  http.get<{ reference: string }>(
    "*/api/v1/documents/:reference/review-status",
    mockRoute(({ params, request }) => {
      const document = readableDocument(params.reference);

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
