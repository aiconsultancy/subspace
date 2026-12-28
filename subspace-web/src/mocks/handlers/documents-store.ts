import {
  issueDocuments as issues,
  projectDocuments as projects,
} from "@/mocks/fixtures/documents.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import {
  canEditProject,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import { liveChange } from "./issues-rules.ts";
import { findIssue } from "./issues-store.ts";

import type { DraftState } from "@/integrations/documents/types.ts";

export type Draft = NonNullable<DraftState["draft"]>;

export const issueDocuments = [...issues];
export const projectDocuments = [...projects];

export const drafts = new Map<string, Draft>();

onMockReset(() => {
  issueDocuments.splice(0, issueDocuments.length, ...issues);
  projectDocuments.splice(0, projectDocuments.length, ...projects);
  drafts.clear();
});

/** The ID of one revision of a document. */
export function revisionId(documentId: string, number: number) {
  return String(number).padStart(8, "0") + documentId.slice(8);
}

/** A project's document by its ID, if the persona can open the project. */
export function readableProjectDocument(id: string) {
  const document = projectDocuments.find((item) => item.id === id);
  const project = document && readableProject(document.projectKey);

  return project && { document, project };
}

export type Params = Record<"project" | "kind" | "documentId", string>;

export function resolveTarget({ project, kind, documentId }: Params) {
  const host = readableProject(project);

  if (!host || host.archived || !canEditProject(host)) return;

  const key = [signedInPerson().id, kind, documentId].join("/");

  if (kind === "issue") {
    const record = issueDocuments.find((item) => item.id === documentId);
    const issue = record && findIssue(record.issueId);
    const current = record?.revisions.at(-1);

    if (
      !record ||
      record.archivedAt ||
      !current ||
      issue?.projectKey !== host.key ||
      issue.archivedAt
    )
      return;

    return { key, record, issue, current, latestRevision: current.number };
  }

  if (kind !== "project") return;

  const current = projectDocuments.find(
    (item) => item.id === documentId && item.projectKey === host.key,
  );

  if (!current || current.archivedAt) return;

  return { key, current, latestRevision: current.revisionNumber };
}

export type Target = NonNullable<ReturnType<typeof resolveTarget>>;

export function appendRevision(target: Target, { title, content }: Draft) {
  const { current, latestRevision } = target;

  if (title === current.title && content === current.content)
    return latestRevision;

  const author = signedInPerson();
  const createdAt = new Date().toISOString();
  const number = latestRevision + 1;

  if (target.record) {
    const { record, issue } = target;
    const next = { title, content, createdAt, author, number, note: null };
    issueDocuments[issueDocuments.indexOf(record)] = {
      ...record,
      revisions: [...record.revisions, next],
    };
    liveChange(issue, "document.revised");
  } else {
    const doc = target.current;

    projectDocuments[projectDocuments.indexOf(doc)] = {
      ...doc,
      earlier: [doc, ...doc.earlier],
      title,
      content,
      revisionNumber: number,
      version: doc.version + 1,
      lastSavedAt: createdAt,
      lastSavedBy: personOf(author),
    };
  }

  return number;
}
