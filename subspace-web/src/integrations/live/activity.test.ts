import { describe, expect, it } from "vitest";

import { affectsChannelStatuses, affectsInbox } from "./activity.ts";

import type { LiveEvent } from "@/lib/live/live-updates.ts";

const issue = (action: string): LiveEvent => ({
  type: "issueChanged",
  change: {
    projectKey: "PLAT",
    issueId: "issue-1",
    identifier: "PLAT-1",
    parentIdentifier: null,
    version: 2,
    action,
    actorType: "human",
    occurredAt: "2026-12-04T09:00:00Z",
  },
});

const decision = (action: string | null): LiveEvent => ({
  type: "decisionChanged",
  decisionId: "decision-1",
  identifier: "D-00001-PLAT",
  action,
});

const reads = {
  inbox: affectsInbox,
  statuses: affectsChannelStatuses,
};

describe("what a live event reads again", () => {
  it.each<[string, LiveEvent, readonly string[]]>([
    ["a decision", decision("decision.updated"), ["statuses"]],
    ["a decision, without an action", decision(null), ["statuses"]],
    ["a new action on a decision", decision("comment.invented"), ["statuses"]],
    ["a comment on a decision", decision("comment.created"), []],
    ["an issue", issue("issueUpdated"), ["statuses"]],
    ["a new action", issue("issueInvented"), ["statuses"]],
    ["a pull request", issue("pullRequestUpdated"), ["statuses"]],
    ["a comment", issue("commentCreated"), []],
    ["a to-do", issue("issueTodoCompleted"), []],
    [
      "a document",
      { type: "documentChanged", documentId: "document-1", commentId: null },
      [],
    ],
  ])("leaves the rest alone for %s", (_name, event, expected) => {
    const affected = (badges: boolean) =>
      Object.entries(reads)
        .filter(([, affects]) => affects(event, badges))
        .map(([name]) => name);

    expect(affected(true)).toStrictEqual(expected);
    // Without counts on the stream, any of these can add to the inbox.
    expect(affected(false).toSorted()).toStrictEqual(
      [...expected, "inbox"].toSorted(),
    );
  });
});
