import { describe, expect, it } from "vitest";

import { sampleRefs } from "@/mocks/fixtures/files-refs.ts";

import { refCardContent, showsAsTile } from "./ref-card-content.ts";

import type {
  ResolvedDecision,
  ResolvedDocument,
  ResolvedIssue,
  ResolvedRef,
} from "@/integrations/refs/types.ts";

const now = new Date("2026-12-03T12:00:00Z");

function sample<Kind extends ResolvedRef["kind"]>(kind: Kind, key: string) {
  const found = sampleRefs.find(
    (ref): ref is Extract<ResolvedRef, { kind: Kind }> =>
      ref.kind === kind && ref.key === key,
  );

  if (found === undefined) throw new Error(`No sample ${key}.`);

  return found;
}

const issue: ResolvedIssue = sample("issue", "PLAT-1");
const tracker: ResolvedIssue = sample("issue", "PLAT-2");
const decision: ResolvedDecision = sample("decision", "D-00001-PLAT");
const document: ResolvedDocument = sample("document", "PLAT-DOC-1");

const pull = sample("pullRequest", "marsh/tracker#43");

describe("pull request cards", () => {
  it("shows the branches, the review and the last update", () => {
    const card = refCardContent(pull, null, now);

    expect(card).toMatchObject({
      meta: "marsh/tracker#43",
      badge: "Open",
      line: "stream-reconnect-backoff into main",
      footer: { byline: "perseus · Approved", time: { text: "19h ago" } },
    });
  });

  it.each([
    [{ isDraft: true }, "Draft"],
    [{ state: "merged" }, "Merged"],
    // GitHub keeps the draft flag of a closed pull request.
    [{ state: "closed", isDraft: true }, "Closed"],
  ] as const)("names the state of %j", (fields, badge) => {
    expect(refCardContent({ ...pull, ...fields }, null, now).badge).toBe(badge);
  });

  it.each([
    [{ review: null }, "perseus"],
    [{ authorLogin: null }, "Approved"],
    [{ authorLogin: null, review: null }, ""],
  ] as const)("leaves out what %j does not know", (fields, byline) => {
    expect(
      refCardContent({ ...pull, ...fields }, null, now).footer?.byline,
    ).toBe(byline);
  });
});

describe("issue cards", () => {
  it("shows the key, state, title and summary", () => {
    const card = refCardContent(issue, null, now);

    expect(card.meta).toBe("PLAT-1");
    expect(card.badge).toBe("In progress");
    expect(card.title).toBe("Sign-in loops after the token expires");
    expect(card.line).toBe(issue.summary);
  });

  it("says who works on it for whom, and when it last moved", () => {
    const card = refCardContent(issue, null, now);

    expect(card.footer?.byline).toBe("Perseus · agent · for Ada Kim");
    expect(card.footer?.time.text).toBe("2h ago");
  });

  it("falls back to the parent, then the tracker's progress", () => {
    expect(refCardContent({ ...issue, summary: " " }, null, now).line).toBe(
      "Sub-issue of PLAT-2: Session reliability",
    );
    expect(refCardContent({ ...tracker, summary: null }, null, now).line).toBe(
      "Tracker: 3 of 5 sub-issues done",
    );
    expect(
      refCardContent({ ...tracker, summary: null, tracker: null }, null, now)
        .line,
    ).toBeNull();
  });

  it("marks archived issues and unassigned ones", () => {
    const card = refCardContent(
      { ...issue, archived: true, assignee: null },
      null,
      now,
    );

    expect(card.meta).toBe("PLAT-1 · Archived");
    expect(card.footer?.avatar).toBeNull();
    expect(card.footer?.byline).toBe("Unassigned · for Ada Kim");
    expect(
      refCardContent({ ...issue, assignee: null, owner: null }, null, now)
        .footer?.byline,
    ).toBe("Unassigned");
  });
});

describe("decision cards", () => {
  it("says who proposed it, never who decided, and has no line", () => {
    const card = refCardContent(decision, null, now);

    expect(card.badge).toBe("Accepted");
    expect(card.line).toBeNull();
    expect(card.footer?.byline).toBe("Proposed by Perseus");
    expect(card.footer?.time.text).toBe("5d ago");
  });

  it("has no avatar or byline when the proposer is unknown", () => {
    const card = refCardContent({ ...decision, proposer: null }, null, now);

    expect(card.footer?.avatar).toBe("none");
    expect(card.footer?.byline).toBe("");
  });
});

describe("document cards", () => {
  it("shows the type and latest revision, with no footer", () => {
    const card = refCardContent(document, null, now);

    expect(card.badge).toBe("Design · revision 3");
    expect(card.line).toBeNull();
    expect(card.footer).toBeNull();
  });

  it("explains a link to an older revision", () => {
    expect(refCardContent(document, 2, now).line).toBe(
      "You are looking at a link to revision 2. The latest is revision 3.",
    );
  });

  it("keeps a revision past the latest as text", () => {
    expect(showsAsTile(document, 3)).toBe(true);
    expect(showsAsTile(document, 4)).toBe(false);
    expect(showsAsTile(issue, 9)).toBe(true);
  });
});
