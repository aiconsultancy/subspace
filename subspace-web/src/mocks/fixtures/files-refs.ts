/**
 * Sample reference tiles and project documents for content tests and the
 * content gallery: what keys resolve to, without the issue, decision and
 * document handlers that other areas own.
 */
import { people } from "./people.ts";

import type { DocumentItem } from "@/components/content/types.ts";
import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { RefResolver, ResolvedRef } from "@/integrations/refs/types.ts";

const ada = { name: people.ada.displayName, agent: false };
const orion = { name: people.orion.displayName, agent: true };

export const sampleRefs: readonly ResolvedRef[] = [
  {
    kind: "issue",
    key: "PLAT-1",
    title: "Sign-in loops after the token expires",
    archived: false,
    stateType: "started",
    stateName: "In progress",
    summary:
      "The refresh path drops the session cookie and sends people back to sign in.",
    parent: { key: "PLAT-2", title: "Session reliability" },
    tracker: null,
    assignee: orion,
    owner: ada,
    activityAt: "2026-12-03T09:30:00Z",
  },
  {
    kind: "issue",
    key: "PLAT-2",
    title: "Session reliability",
    archived: false,
    stateType: "started",
    stateName: "In progress",
    summary: null,
    parent: null,
    tracker: { done: 3, total: 5 },
    assignee: null,
    owner: ada,
    activityAt: "2026-12-02T16:05:00Z",
  },
  {
    kind: "issue",
    key: "PLAT-3",
    title: "Retire the old export job",
    archived: true,
    stateType: "completed",
    stateName: "Done",
    summary: null,
    parent: null,
    tracker: null,
    assignee: ada,
    owner: null,
    activityAt: "2026-11-20T11:00:00Z",
  },
  {
    kind: "decision",
    key: "D-00001-PLAT",
    title: "Keep sessions in the API, not the browser",
    status: "accepted",
    proposer: orion,
    decidedOn: "2026-11-28",
  },
  {
    kind: "document",
    key: "PLAT-DOC-1",
    title: "Session design",
    type: "Design",
    revision: 3,
  },
];

/** Resolves the sample keys; any other key stays plain text. */
export const sampleRefResolver: RefResolver = async (target) => {
  await Promise.resolve();

  return (
    sampleRefs.find(
      (ref) => ref.kind === target.kind && ref.key === target.key,
    ) ?? null
  );
};

export const sampleDocuments: readonly DocumentItem[] = [
  {
    projectKey: "PLAT",
    id: "00000000-0000-4000-8000-00000000f201",
    title: "Session design",
    typeName: "Design",
    revision: 3,
  },
  {
    projectKey: "PLAT",
    id: "00000000-0000-4000-8000-00000000f202",
    title: "Runbook",
    typeName: null,
    revision: 1,
  },
];

const documentContent: Readonly<Record<string, string>> = {
  "00000000-0000-4000-8000-00000000f201": [
    "# Session design",
    "",
    "Sessions live in the API, as D-00001-PLAT records. PLAT-1 tracks the refresh bug.",
    "",
    "## Refresh",
    "",
    "- The API renews the session before it expires.",
    "- The browser never stores the token.",
    "",
  ].join("\n"),
  "00000000-0000-4000-8000-00000000f202": "",
};

/** `GET /projects/{project}/documents/{id}` for a sample document, or null. */
export function sampleProjectDocument(
  projectKey: string,
  documentId: string,
): ProjectDocument | null {
  const item = sampleDocuments.find(
    (document) =>
      document.projectKey === projectKey && document.id === documentId,
  );

  if (item === undefined) return null;

  return {
    id: item.id,
    title: item.title,
    version: item.revision,
    revisionNumber: item.revision,
    archivedAt: null,
    documentType:
      item.typeName === null
        ? null
        : {
            id: "00000000-0000-4000-8000-00000000f2a1",
            name: item.typeName,
            isActive: true,
          },
    content: documentContent[item.id] ?? "",
  };
}
