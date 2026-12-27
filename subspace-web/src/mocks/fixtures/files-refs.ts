/**
 * Sample reference tiles and document tiles for content tests and the
 * content gallery: what keys resolve to, without the issue, decision and
 * document handlers that other areas own.
 */
import { projectDocuments } from "./documents.ts";
import { people } from "./people.ts";

import type { DocumentItem } from "@/components/content/types.ts";
import type { RefResolver, ResolvedRef } from "@/integrations/refs/types.ts";

const ada = { name: people.ada.displayName, agent: false };
const perseus = { name: people.perseus.displayName, agent: true };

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
    assignee: perseus,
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
    proposer: perseus,
    decidedOn: "2026-11-28",
  },
  {
    kind: "document",
    key: "PLAT-DOC-1",
    title: "Session design",
    type: "Design",
    revision: 3,
  },
  {
    kind: "pullRequest",
    key: "marsh/tracker#43",
    title: "Back off before reconnecting the update stream",
    authorLogin: "perseus",
    state: "open",
    isDraft: false,
    headBranch: "stream-reconnect-backoff",
    baseBranch: "main",
    review: "approved",
    githubUpdatedAt: "2026-12-02T16:45:00Z",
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

/**
 * Document tiles: one project document with content and one empty, as the
 * documents mock serves them.
 */
export const sampleDocuments: readonly DocumentItem[] = [
  "Platform API architecture",
  "Mobile release plan",
].flatMap((title) =>
  projectDocuments
    .filter((document) => document.title === title)
    .map((document) => ({
      projectKey: document.projectKey,
      id: document.id,
      title: document.title,
      typeName: document.documentType?.name ?? null,
      revision: document.revisionNumber,
    })),
);
