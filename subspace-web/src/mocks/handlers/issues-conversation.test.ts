import { describe, expect, it } from "vitest";

import { commentId } from "@/mocks/fixtures/issues-conversation.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

const comments = "/issues/PLAT-31/comments";
const root = `${comments}/${commentId(1)}`;
const reply = `${comments}/${commentId(2)}`;
const archive = { method: "PATCH", body: { archived: true, version: 1 } };

describe("the comments mock", () => {
  it("sends the first replies with each root only when asked", async () => {
    const second = await call(comments, {
      method: "POST",
      body: { body: "A second reply", parentCommentId: commentId(1) },
    });

    const plain = await call<{ items: object[] }>(comments);

    const first = await call<{ items: object[]; nextCursor: string }>(
      `${root}/replies?limit=1`,
    );

    expect(plain.body.items[0]).not.toHaveProperty("replies");
    expect(first.body.items).toHaveLength(1);
    await expect(
      call(
        `${root}/replies?cursor=${encodeURIComponent(first.body.nextCursor)}`,
      ),
    ).resolves.toMatchObject({ body: { items: [second.body] } });
    await expect(call(`${comments}?replies=1`)).resolves.toMatchObject({
      body: {
        items: [
          { id: commentId(1), replies: first.body },
          ...plain.body.items.slice(1),
        ],
      },
    });
  });

  it.each([
    ["01", 200],
    ["1.", 400],
    ["11", 400],
  ])("answers a reply limit of %s as the API does", async (limit, status) => {
    await expect(call(`${comments}?replies=${limit}`)).resolves.toMatchObject({
      status,
    });
  });
});

describe("the thread archive mock", () => {
  it("only lets writers archive roots on visible issues", async () => {
    await expect(call(reply, archive)).resolves.toMatchObject({ status: 400 });
    await expect(
      call(`/issues/PLAT-4/comments/${commentId(1)}`, archive),
    ).resolves.toMatchObject({ status: 404 });
    setPersona("viewer");
    await expect(call(root, archive)).resolves.toMatchObject({ status: 403 });
  });

  it("checks versions and keeps archived replies read-only", async () => {
    await expect(call(root, archive)).resolves.toMatchObject({
      status: 200,
      body: { version: 2 },
    });
    await expect(call(root, archive)).resolves.toMatchObject({
      status: 409,
      body: { currentVersion: 2 },
    });
    await expect(
      call(reply, { method: "PUT", body: { body: "Change", version: 1 } }),
    ).resolves.toMatchObject({ status: 409 });
    await expect(
      call(comments, {
        method: "POST",
        body: { body: "New", parentCommentId: commentId(1) },
      }),
    ).resolves.toMatchObject({ status: 409 });
    await expect(
      call(`${root}/resolution`, {
        method: "PUT",
        body: { resolved: true, version: 2 },
      }),
    ).resolves.toMatchObject({ status: 409 });
  });

  it("pages only archived threads for a viewer", async () => {
    await call(root, archive);
    await call(`${comments}/${commentId(3)}`, archive);
    setPersona("viewer");
    await expect(
      call(`${comments}?archived=true&limit=1`),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        items: [{ id: commentId(1), archivedAt: expect.any(String) }],
        nextCursor: expect.any(String),
      },
    });
    await expect(call(`${root}/replies`)).resolves.toMatchObject({
      body: { items: [{ id: commentId(2), archivedAt: expect.any(String) }] },
    });
    await expect(
      call(`${comments}?archived=true&limit=201`),
    ).resolves.toMatchObject({ status: 400 });
  });
});
