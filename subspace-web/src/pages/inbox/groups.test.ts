import { describe, expect, it } from "vitest";

import { groupByRecord } from "./groups.ts";

import type { NotificationItem } from "@/integrations/notifications/types.ts";

function about(
  id: string,
  record: Partial<
    Pick<NotificationItem, "decisionId" | "documentId" | "issueId">
  >,
): NotificationItem {
  return {
    id,
    type: "issueCommentAdded",
    title: `Comment ${id}`,
    body: "",
    isRead: false,
    createdAt: "2026-12-03T10:00:00Z",
    actorKind: "agent",
    actorUserId: "agent",
    actionUrl: "/",
    changeId: id,
    commentId: null,
    decisionId: null,
    documentId: null,
    issueId: null,
    relatedEntityId: "related",
    relatedEntityType: "Issue",
    ...record,
  };
}

describe("groupByRecord", () => {
  it("gathers what is about one record at its newest row's place", () => {
    const groups = groupByRecord([
      about("4", { issueId: "a" }),
      about("3", { decisionId: "a" }),
      about("2", { issueId: "a" }),
      about("1", { issueId: "b" }),
    ]);

    expect(
      groups.map(({ newest, earlier }) => [
        newest.id,
        earlier.map((item) => item.id),
      ]),
    ).toStrictEqual([
      ["4", ["2"]],
      ["3", []],
      ["1", []],
    ]);
  });
});
