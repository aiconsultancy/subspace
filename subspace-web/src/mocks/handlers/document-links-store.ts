/** Which issues link to project and initiative documents, and where a document is used. */
import { issueDocumentLinks } from "@/mocks/fixtures/documents.ts";
import { readableProjects, signedInPerson } from "@/mocks/scope.ts";
import { onMockReset } from "@/mocks/state.ts";

import {
  activeChildren,
  isLinkedToProject,
  readableHome,
} from "./documents-store.ts";
import { liveChange } from "./issues-rules.ts";
import {
  canRead,
  issueStore,
  keyOf,
  projectOf,
  recordActivity,
} from "./issues-store.ts";

import type {
  DocumentListItem,
  DocumentUse,
} from "@/integrations/documents/types.ts";
import type { FixtureHeldDocument } from "@/mocks/fixtures/document-seeds.ts";

import type { IssueRecord } from "./issues-store.ts";

/** Document IDs by issue key. */
let links = new Map(Object.entries(issueDocumentLinks));

onMockReset(() => {
  links = new Map(Object.entries(issueDocumentLinks));
});

export function linkedDocumentIds(issue: IssueRecord) {
  return links.get(keyOf(issue)) ?? [];
}

/**
 * Links or unlinks documents, and tells whether that changed anything. As
 * in the API, a change raises the issue's version once.
 */
export function changeLinks(
  issue: IssueRecord,
  ids: readonly string[],
  linking: boolean,
) {
  const before = linkedDocumentIds(issue);

  const after = linking
    ? [...new Set([...before, ...ids])]
    : before.filter((id) => !ids.includes(id));

  if (after.length === before.length) return false;

  links.set(keyOf(issue), after);
  issue.version += 1;
  recordActivity(issue, "issue.changed", signedInPerson().id, {
    fields: ["documentReferences"],
  });
  liveChange(issue, "issueUpdated");

  return true;
}

/** The issues, then the projects, that link to a document and that the persona can open. */
export function usesOf(document: FixtureHeldDocument): DocumentUse[] {
  const issues = issueStore()
    .issues.filter(
      (issue) =>
        canRead(issue) && linkedDocumentIds(issue).includes(document.id),
    )
    .map((issue) => {
      const project = projectOf(issue);

      return {
        target: { kind: "issue" as const, id: issue.id },
        label: `${keyOf(issue)}: ${issue.title}`,
        archived: issue.archivedAt !== null,
        project: project ? { id: project.id, name: project.name } : null,
      };
    });

  const projects = readableProjects()
    .filter(({ key }) => isLinkedToProject(document, key))
    .map(({ id, name, archived }) => ({
      target: { kind: "project" as const, id },
      label: name,
      archived,
      project: null,
    }));

  return [...issues, ...projects];
}

/** A document as the lists show it, or undefined if the persona cannot read it. */
export function listItem(
  document: FixtureHeldDocument,
): DocumentListItem | undefined {
  const home = readableHome(document);

  if (!home) return;

  const uses = usesOf(document);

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
    childCount: activeChildren(document.id).length,
    home,
    usedIn: { items: uses, nextCursor: null, totalCount: uses.length },
  };
}
