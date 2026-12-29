import { describe, expect, it } from "vitest";

import { listNeeds, mentionNeed, needKinds } from "./needs.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";
import type { Need, NeedKind, NeedSource } from "./needs.ts";

function need(kind: NeedKind, key: string, at: string | null): Need {
  return {
    key,
    kind,
    title: key,
    detail: "",
    at,
    link: needKinds[kind].all,
  };
}

type Listed = Omit<NeedSource, "read">;

function source(kind: NeedKind, needs: readonly Need[], more = false): Listed {
  return { kind, needs, more };
}

function keys(sources: readonly Listed[]) {
  return listNeeds(sources).rows.map(({ key }) => key);
}

describe("listNeeds", () => {
  it("puts the newest first whatever its kind, and what has no date last", () => {
    expect(
      keys([
        source("decision", [need("decision", "older", "2026-12-01T09:00:00Z")]),
        source("mention", [need("mention", "newest", "2026-12-03T09:00:00Z")]),
        source("access", [
          need("access", "never", null),
          need("access", "between", "2026-12-02T09:00:00Z"),
        ]),
      ]),
    ).toStrictEqual(["newest", "between", "older", "never"]);
  });

  it("puts what is urgent before what is newer", () => {
    const urgent = need("request", "urgent", "2026-12-01T09:00:00Z");
    const newer = need("mention", "newer", "2026-12-03T09:00:00Z");

    expect(
      keys([
        source("mention", [newer]),
        source("request", [{ ...urgent, urgent: true }]),
      ]),
    ).toStrictEqual(["urgent", "newer"]);
  });

  it("keeps the five newest of a kind and leaves the rest to its page", () => {
    const mentions = [3, 1, 6, 2, 5, 4].map((day) =>
      need("mention", `day-${day}`, `2026-12-0${day}T09:00:00Z`),
    );

    const decision = need("decision", "decision", "2026-11-01T09:00:00Z");

    const { rows, rest } = listNeeds([
      source("mention", mentions),
      source("decision", [decision]),
    ]);

    expect(rows.map(({ key }) => key)).toStrictEqual([
      "day-6",
      "day-5",
      "day-4",
      "day-3",
      "day-2",
      "decision",
    ]);
    expect(rest).toStrictEqual([needKinds.mention]);
  });

  it("offers the rest when the API has more than it sent", () => {
    expect(listNeeds([source("access", [], true)]).rest).toStrictEqual([
      needKinds.access,
    ]);
  });
});

describe("mentionNeed", () => {
  const notification: NotificationItem = {
    id: "notification-1",
    type: "mentioned",
    title: "Check the retry limits",
    body: "A person mentioned you.",
    isRead: false,
    createdAt: "2026-12-01T09:00:00Z",
    relatedEntityType: "Issue",
    relatedEntityId: "issue-1",
    actionUrl: "/api/v1/issues/issue-1",
    issueId: "issue-1",
    decisionId: null,
    documentId: null,
    commentId: null,
    actorUserId: "person-1",
    actorKind: "human",
    changeId: "change-1",
  };

  it("opens the comment by the record's ID until its key is known", () => {
    const inIssue = {
      ...notification,
      issueId: "issue-1",
      decisionId: null,
      commentId: "comment-1",
    };

    const inDecision = {
      ...notification,
      issueId: null,
      decisionId: "decision-1",
      commentId: null,
    };

    expect(mentionNeed(inIssue).link).toStrictEqual({
      to: "/issues/$issueKey",
      params: { issueKey: "issue-1" },
      hash: "comment-comment-1",
    });
    expect(mentionNeed(inIssue, "PLAT-31").link).toMatchObject({
      params: { issueKey: "PLAT-31" },
    });
    expect(mentionNeed(inDecision).link).toStrictEqual({
      to: "/decisions/$decisionId",
      params: { decisionId: "decision-1" },
      hash: "",
    });
  });
});
