import { describe, expect, it } from "vitest";

import { documentCommentId } from "@/mocks/fixtures/document-comments.ts";
import {
  launchPrinciplesId,
  issueDocumentIds,
} from "@/mocks/fixtures/documents.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { onLive, setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import { replace } from "./documents-store.ts";
import { projects } from "./project-store.ts";

import type { DocumentComment } from "@/integrations/documents/comments.ts";
import type { MockLiveEvent } from "@/mocks/state.ts";

const document = `/documents/${webDocumentIds.brief}`;
const comments = `${document}/comments`;

/** Ada's own comment, on revision 1. */
const own = `${comments}/${documentCommentId(1)}`;
const reply = `${comments}/${documentCommentId(6)}`;
const others = `${comments}/${documentCommentId(5)}`;

async function post(body: Record<string, unknown>, path = comments) {
  return call<DocumentComment>(path, { method: "POST", body });
}

async function put(path: string, body: Record<string, unknown>) {
  return call<DocumentComment>(path, { method: "PUT", body });
}

function onPassage(passage: Record<string, unknown>) {
  return { body: "Why?", passage: { revisionNumber: 2, ...passage } };
}

const refusal = (status: number, detail: string) => ({
  status,
  body: { detail },
});

describe("the mock's comments on a document", () => {
  it("lists the threads oldest first, a page at a time", async () => {
    const first = await call<{
      items: DocumentComment[];
      nextCursor: string;
    }>(`${comments}?limit=2`);

    expect(first.body.items).toMatchObject([
      { id: documentCommentId(1), replyCount: 0, hasReplies: false },
      {
        id: documentCommentId(2),
        replyCount: 1,
        resolved: true,
        resolvedBy: { displayName: "Joe Santos" },
      },
    ]);

    await expect(
      call(`${comments}?limit=2&cursor=${first.body.nextCursor}`),
    ).resolves.toMatchObject({
      body: {
        items: [{ id: documentCommentId(4) }, { id: documentCommentId(5) }],
      },
    });

    await expect(call(`${others}/replies`)).resolves.toMatchObject({
      body: { items: [{ id: documentCommentId(6) }], nextCursor: null },
    });
    await expect(call(`${reply}/replies`)).resolves.toMatchObject(
      refusal(404, "Comment thread not found."),
    );
  });

  it("keeps up to 200 characters on each side of a passage", async () => {
    const { status, body } = await post(
      onPassage({ quote: "a limit", before: "a receipt, " }),
    );

    expect(status).toBe(201);
    expect(body).toMatchObject({
      version: 1,
      actualAuthor: { displayName: "Ada Kim" },
      passage: { revisionNumber: 2, quote: "a limit" },
    });
    expect(body.passage?.before).toMatch(/an invoice, a receipt, $/u);
    expect(body.passage?.after).toMatch(/^\.\n\nThe portal shows/u);
    expect(body.passage?.after).toHaveLength(200);
  });

  it.each([
    [
      "a passage that is not there",
      onPassage({ quote: "No such words" }),
      400,
      "The quoted passage is not in that revision.",
    ],
    [
      "a passage that is there twice",
      onPassage({ quote: "invoice" }),
      400,
      "The passage appears more than once. Send more of the text around it.",
    ],
    [
      "a revision that does not exist",
      onPassage({ quote: "a limit", revisionNumber: 9 }),
      404,
      "Document revision not found.",
    ],
    [
      "a reply with a passage",
      {
        ...onPassage({ quote: "a limit" }),
        parentCommentId: documentCommentId(5),
      },
      400,
      "A reply cannot quote a passage.",
    ],
    [
      "a reply to a reply",
      { body: "Why?", parentCommentId: documentCommentId(6) },
      404,
      "Comment thread not found.",
    ],
    [
      "a mention of nobody",
      { body: "@[Nobody](member:00000000-0000-4000-8000-00000000ffff)" },
      400,
      "Mention existing active members of this organisation.",
    ],
    [
      "a comment without text",
      { body: "  " },
      400,
      "The request contains invalid fields.",
    ],
    [
      "too long a passage",
      onPassage({ quote: "a".repeat(10_001) }),
      400,
      "The request contains invalid fields.",
    ],
  ])("refuses %s", async (_what, body, status, detail) => {
    await expect(post(body)).resolves.toMatchObject(refusal(status, detail));
  });

  it("lets only the author edit, and checks the version", async () => {
    await expect(
      put(others, { body: "Mine now", version: 1 }),
    ).resolves.toMatchObject(refusal(403, "You cannot change this comment."));

    await expect(
      put(own, { body: " Better. ", version: 1 }),
    ).resolves.toMatchObject({
      status: 200,
      body: { body: "Better.", version: 2, editedAt: expect.any(String) },
    });

    await expect(put(own, { body: "Late", version: 1 })).resolves.toMatchObject(
      {
        status: 409,
        body: { detail: "The comment version is stale.", currentVersion: 2 },
      },
    );

    // The same text again changes nothing.
    await expect(
      put(own, { body: "Better.", version: 2 }),
    ).resolves.toMatchObject({ status: 200, body: { version: 2 } });
  });

  it("keeps a deleted comment's place and replies, and takes no new ones", async () => {
    await expect(
      post({ version: 1 }, `${others}/delete`),
    ).resolves.toMatchObject({
      status: 200,
      body: { body: "", deletedAt: expect.any(String), replyCount: 1 },
    });
    await expect(
      post({ body: "Too late", parentCommentId: documentCommentId(5) }),
    ).resolves.toMatchObject(refusal(404, "Comment thread not found."));
    await expect(
      put(`${others}/resolution`, { resolved: true, version: 2 }),
    ).resolves.toMatchObject(refusal(409, "The comment has been deleted."));
    await expect(
      post({ version: 2 }, `${others}/delete`),
    ).resolves.toMatchObject({ status: 200, body: { version: 2 } });
  });

  it("resolves and reopens a thread, not a reply", async () => {
    await expect(
      put(`${others}/resolution`, { resolved: true, version: 1 }),
    ).resolves.toMatchObject({
      body: { resolved: true, resolvedBy: { displayName: "Ada Kim" } },
    });
    await expect(
      put(`${others}/resolution`, { resolved: false, version: 2 }),
    ).resolves.toMatchObject({
      body: { resolved: false, resolvedBy: null, resolvedAt: null, version: 3 },
    });
    await expect(
      put(`${reply}/resolution`, { resolved: true, version: 1 }),
    ).resolves.toMatchObject(
      refusal(400, "Resolution applies to root threads."),
    );
  });

  it("announces each change", async () => {
    const events: MockLiveEvent[] = [];
    const stop = onLive((event) => events.push(event));

    await post({ body: "Hello" });
    await put(own, { body: "Changed", version: 1 });
    await put(`${others}/resolution`, { resolved: true, version: 1 });
    await post({ version: 2 }, `${own}/delete`);
    stop();

    expect(events.map(({ data }) => data["action"])).toStrictEqual([
      "comment.created",
      "comment.edited",
      "comment.resolved",
      "comment.deleted",
    ]);
    expect(events[1]).toMatchObject({
      event: "documentChanged",
      data: {
        documentId: webDocumentIds.brief,
        commentId: documentCommentId(1),
        actorType: "human",
      },
    });
  });
});

describe("who may comment in the mock", () => {
  it("lets a viewer read and follow, but not comment", async () => {
    setPersona("viewer");

    await expect(call(comments)).resolves.toMatchObject({ status: 200 });
    await expect(
      put(`${document}/subscription`, { subscribed: true }),
    ).resolves.toMatchObject({ status: 200 });
    await expect(post({ body: "Hello" })).resolves.toMatchObject(
      refusal(403, "Contributing to this project requires Contributor access."),
    );
    await expect(
      post({ body: "Hello" }, `/documents/${launchPrinciplesId}/comments`),
    ).resolves.toMatchObject(
      refusal(
        403,
        "Contributing to this initiative requires Contributor access.",
      ),
    );
  });

  it("takes comments on an initiative's document from its contributors", async () => {
    setPersona("contributor");

    await expect(
      post({ body: "Hello" }, `/documents/${launchPrinciplesId}/comments`),
    ).resolves.toMatchObject({
      status: 201,
      body: { actualAuthor: { userId: people.rui.id } },
    });
  });

  it("answers for an issue's document as for a missing one", async () => {
    const path = `/documents/${issueDocumentIds.platDoc4}/comments`;

    await expect(call(path)).resolves.toMatchObject(
      refusal(404, "Document not found."),
    );
    await expect(post({ body: "Hello" }, path)).resolves.toMatchObject(
      refusal(404, "Document not found."),
    );
  });

  it("leaves an archived document's comments as they are", async () => {
    replace(webDocumentIds.brief, { archivedAt: "2026-12-03T12:00:00Z" });

    await expect(call(comments)).resolves.toMatchObject({ status: 200 });
    await expect(post({ body: "Hello" })).resolves.toMatchObject(
      refusal(409, "Unarchive the document before editing."),
    );
    await expect(
      put(`${document}/subscription`, { subscribed: false }),
    ).resolves.toMatchObject({ status: 200 });
  });

  it("leaves the comments in an archived project as they are", async () => {
    const index = projects.findIndex(({ key }) => key === "WEB");
    const [project] = projects.slice(index, index + 1);

    projects.splice(index, 1, Object.assign({}, project, { archived: true }));

    await expect(post({ body: "Hello" })).resolves.toMatchObject(
      refusal(409, "Unarchive the project before changing documents."),
    );
  });
});

describe("following a document in the mock", () => {
  it("starts with the first comment, unless the person chose not to", async () => {
    const path = `/documents/${launchPrinciplesId}`;

    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: false, explicitChoice: false } },
    });
    await post({ body: "Hello" }, `${path}/comments`);
    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: true, explicitChoice: false } },
    });

    const choice = { subscribed: false, explicitChoice: true };

    await expect(
      put(`${path}/subscription`, { subscribed: false }),
    ).resolves.toMatchObject({
      body: { documentId: launchPrinciplesId, ...choice },
    });
    await post({ body: "Hello again" }, `${path}/comments`);
    await expect(call(path)).resolves.toMatchObject({
      body: { version: 1, subscription: choice },
    });
  });

  it("is each person's own choice", async () => {
    const path = `/documents/${launchPrinciplesId}`;

    await put(`${path}/subscription`, { subscribed: true });
    setPersona("viewer");
    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: false, explicitChoice: false } },
    });
    await put(`${path}/subscription`, { subscribed: false });
    setPersona("admin");
    await expect(call(path)).resolves.toMatchObject({
      body: { subscription: { subscribed: true, explicitChoice: true } },
    });
  });
});
