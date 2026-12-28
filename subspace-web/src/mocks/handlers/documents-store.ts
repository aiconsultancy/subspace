import {
  initiativeDocuments as initiativeHeld,
  issueDocuments as issues,
  projectDocuments as projects,
} from "@/mocks/fixtures/documents.ts";
import { isRecord } from "@/lib/is-record.ts";
import { initiatives } from "@/mocks/fixtures/initiatives.ts";
import { personOf } from "@/mocks/fixtures/people.ts";
import {
  canEditProject,
  initiativeAccess,
  readableProject,
  signedInPerson,
} from "@/mocks/scope.ts";
import { emitLive, onMockReset } from "@/mocks/state.ts";

import { liveChange } from "./issues-rules.ts";
import { findIssue } from "./issues-store.ts";

import type {
  DocumentHome,
  DraftState,
} from "@/integrations/documents/types.ts";
import type {
  FixtureHeldDocument,
  FixtureProjectDocument,
  FixtureSavedDocument,
} from "@/mocks/fixtures/document-seeds.ts";

export type Draft = NonNullable<DraftState["draft"]>;

export const issueDocuments = [...issues];
export const projectDocuments = [...projects];
export const initiativeDocuments = [...initiativeHeld];

export const drafts = new Map<string, Draft>();

onMockReset(() => {
  issueDocuments.splice(0, issueDocuments.length, ...issues);
  projectDocuments.splice(0, projectDocuments.length, ...projects);
  initiativeDocuments.splice(0, initiativeDocuments.length, ...initiativeHeld);
  drafts.clear();
});

/** The ID of one revision of a document. */
export function revisionId(documentId: string, number: number) {
  return String(number).padStart(8, "0") + documentId.slice(8);
}

/** Every project's and initiative's document. */
export function savedDocuments(): readonly FixtureHeldDocument[] {
  return [...projectDocuments, ...initiativeDocuments];
}

/** The active pages directly below a document, in their set order. */
export function activeChildren(parentId: string) {
  return savedDocuments().filter(
    (item) => item.parentId === parentId && item.archivedAt === null,
  );
}

/** The pages above a document, from the top. */
export function ancestorsOf({
  parentId,
}: Pick<FixtureHeldDocument, "parentId">): FixtureHeldDocument[] {
  const parent = savedDocuments().find((item) => item.id === parentId);

  return parent ? [...ancestorsOf(parent), parent] : [];
}

/** Every page below a document, archived ones included. */
export function pagesBelow(id: string): FixtureProjectDocument[] {
  return projectDocuments.flatMap((item) =>
    item.parentId === id ? [item, ...pagesBelow(item.id)] : [],
  );
}

/** How many levels a page and those below it take. */
export function levelsFrom(id: string): number {
  const children = projectDocuments.filter((item) => item.parentId === id);

  return 1 + Math.max(0, ...children.map((child) => levelsFrom(child.id)));
}

/** The list that holds a document, and its place there. */
function placeOf(id: string) {
  const list: FixtureHeldDocument[] = initiativeDocuments.some(
    (item) => item.id === id,
  )
    ? initiativeDocuments
    : projectDocuments;

  return { list, index: list.findIndex((item) => item.id === id) };
}

/** Changes a document, as a write of someone else does too. */
export function replace(id: string, change: Partial<FixtureSavedDocument>) {
  const { list, index } = placeOf(id);
  const current = list[index];

  if (!current) throw new Error(`No document ${id}.`);

  list[index] = { ...current, ...change, version: current.version + 1 };
}

/** Whether the persona follows a document. It is no change of the document. */
export function setSubscription(
  id: string,
  subscription: FixtureSavedDocument["subscription"],
) {
  const { list, index } = placeOf(id);
  const current = list[index];

  if (current) list[index] = { ...current, subscription };
}

/** Moves a page under a parent, to the place in its list that `index` has now, or to the end. */
export function putAt(id: string, parentId: string | null, index?: number) {
  replace(id, { parentId });

  const { list, index: from } = placeOf(id);
  const to = index ?? list.length;

  list.splice(to > from ? to - 1 : to, 0, ...list.splice(from, 1));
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

/** A document's title as it is saved, or null when it does not fit. */
export function savedTitle(title: unknown) {
  const trimmed = typeof title === "string" ? title.trim() : "";

  return trimmed === "" || trimmed.length > 200 || /\p{Cc}/u.test(trimmed)
    ? null
    : trimmed;
}

/** A project's document by its ID, if the persona can open the project. */
export function readableProjectDocument(id: string) {
  const document = projectDocuments.find((item) => item.id === id);
  const project = document && readableProject(document.projectKey);

  return project && { document, project };
}

export type ReadableProjectDocument = NonNullable<
  ReturnType<typeof readableProjectDocument>
>;

/** A document's home, if the persona can open it: its home decides who reads it. */
export function readableHome({
  projectKey,
  initiativeId,
}: FixtureHeldDocument): DocumentHome | undefined {
  if (projectKey !== undefined) {
    const project = readableProject(projectKey);

    return project && { kind: "project", id: project.id, name: project.name };
  }

  const initiative = initiatives.find(({ id }) => id === initiativeId);

  return initiative && initiativeAccess(initiative.id)
    ? { kind: "initiative", id: initiative.id, name: initiative.name }
    : undefined;
}

/** Whether a project links to a document. A home project always does. */
export function isLinkedToProject(
  { projectKey, linkedProjectKeys }: FixtureHeldDocument,
  key: string,
) {
  return projectKey === key || linkedProjectKeys?.includes(key) === true;
}

/** A document by its ID, if the persona can open the project or initiative that holds it. */
export function readableSavedDocument(id: string) {
  const document = savedDocuments().find((item) => item.id === id);
  const home = document && readableHome(document);

  return home && { document, home };
}

/** One line of a document's text around the first match, cut as the API cuts it. */
export function snippetOf(content: string, query: string): string | null {
  const folded = content.toLowerCase();
  const start = folded.indexOf(query);

  if (start === -1 || folded.length !== content.length) return null;

  const end = start + query.length;
  const before = Array.from(content.slice(0, start));
  const after = Array.from(content.slice(end));
  const cutStart = before.length > 60;
  const cutEnd = after.length > 100;
  const leading = before.slice(-60).join("");
  const trailing = after.slice(0, 100).join("");

  const prefix =
    cutStart && /\S/u.test(before.at(-61) ?? "")
      ? leading.replace(/^\S{1,20}(?=\s)/u, "")
      : leading;

  const suffix =
    cutEnd && /\S/u.test(after[100] ?? "")
      ? trailing.replace(/(?<=\s)\S{1,20}$/u, "")
      : trailing;

  const line = `${prefix}${content.slice(start, end)}${suffix}`
    .replaceAll(/\s+/gu, " ")
    .trim();

  return `${cutStart ? "…" : ""}${line}${cutEnd ? "…" : ""}`;
}

export type Params = Record<"project" | "kind" | "documentId", string>;

/** A project whose documents the persona can change. */
function editableProject(reference: string) {
  const project = readableProject(reference);

  return project && !project.archived && canEditProject(project)
    ? project
    : undefined;
}

export function resolveTarget({ project, kind, documentId }: Params) {
  const host = editableProject(project);

  if (!host) return;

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
    (item) => item.id === documentId && isLinkedToProject(item, host.key),
  );

  // A link lets nobody edit a document that they cannot edit at its home.
  if (!current || current.archivedAt || !editableProject(current.projectKey))
    return;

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
    liveChange(issue, "issueUpdated");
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
    emitLive({
      event: "documentChanged",
      data: {
        documentId: doc.id,
        commentId: null,
        action: "revision.created",
        actorType: author.kind,
      },
    });
  }

  return number;
}
