import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { call } from "@/test/mock-requests.ts";

import { changedReads } from "./changed-reads.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

const rows = [issueKeys.children, issueKeys.relations];

/** An issue with a parent, and a child and a relation on a later page only. */
async function openIssue() {
  const { body } = await call<IssueDetail>("/issues/PLAT-31");
  const { body: other } = await call<IssueDetail>("/issues/PLAT-12");
  const client = new QueryClient();

  const issue = {
    ...body,
    parent: { ...other, id: "parent", identifier: "PLAT-901", archived: false },
    relations: { ...body.relations, nextCursor: "more" },
  };

  client.setQueryData(issueKeys.children("PLAT-31"), [
    { ...other, id: "later-child", identifier: "PLAT-902" },
  ]);
  client.setQueryData(issueKeys.relationsAfter("PLAT-31", "more"), {
    pages: [{ items: [{ ...other, id: "later-relation" }], nextCursor: null }],
    pageParams: ["more"],
  });

  return { client, issue };
}

describe("changedReads", () => {
  it.each([
    ["the parent, moved", "parent", "MOB-1", null, rows],
    ["a later child, moved", "later-child", "MOB-1", null, rows],
    [
      "a later child, given another parent",
      "later-child",
      "PLAT-902",
      "PLAT-999",
      rows,
    ],
    ["a later relation, moved", "later-relation", "MOB-1", null, rows],
    ["a new child", "new", "PLAT-950", "PLAT-31", rows],
    ["a child of a child", "new", "PLAT-950", "PLAT-902", rows],
    ["an issue that is not shown", "new", "PLAT-950", "PLAT-999", null],
  ])(
    "finds %s",
    async (_name, issueId, identifier, parentIdentifier, expected) => {
      const { client, issue } = await openIssue();

      const change = {
        projectKey: "PLAT",
        issueId,
        identifier,
        parentIdentifier,
        version: 2,
        action: "issueUpdated",
        actorType: "human",
        occurredAt: "2026-12-04T09:00:00Z",
      };

      expect(changedReads(client, change, issue)).toStrictEqual(expected);
      expect(
        changedReads(client, { ...change, action: "commentCreated" }, issue),
      ).toBeNull();
    },
  );
});
