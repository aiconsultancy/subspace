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
import { isRecord } from "@/lib/is-record.ts";
import { mockRoute, paginate, problem } from "@/mocks/http.ts";
import { readableProject } from "@/mocks/scope.ts";

import { findIssue } from "./issues-store.ts";

import type {
  FixtureIssueDocument,
  FixtureRevision,
} from "@/mocks/fixtures/documents.ts";

function readableDocument(reference: string) {
  const wanted = reference.toUpperCase();
  const document = issueDocuments.find((item) => item.reference === wanted);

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

export const handlers = [
  http.get<{ project: string }>(
    "*/api/v1/projects/:project/documents",
    mockRoute(async ({ params, request }) => {
      const project = readableProject(params.project);

      if (!project) return problem(404, "Project not found.");

      const items = projectDocuments
        .filter((document) => document.projectKey === project.key)
        .map(({ projectKey: _key, content: _content, ...summary }) => summary);

      const page = paginate(items, new URL(request.url));

      if (page.status !== 200) return page;

      const body: unknown = await page.json();

      if (!isRecord(body)) return page;

      return HttpResponse.json({
        version: 1,
        canChangeReferences: false,
        canCreate: false,
        ...body,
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

      return paginate(items, new URL(request.url), { maxLimit: 100 });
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
