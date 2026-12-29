import { describe, expect, it } from "vitest";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { setPersona } from "@/mocks/state.ts";
import { get, json, send } from "@/test/mock-requests.ts";

const architecture = `/documents/${architectureId}`;
const mobile = "/documents/00000000-0000-4000-8000-000000000904";

describe("document revision mocks", () => {
  it("pages project revision metadata newest first and serves the selected snapshot", async () => {
    const list = await get(`${architecture}/revisions?limit=1`);
    const snapshot = await get(`${architecture}/revisions/2`);

    await expect(json(list)).resolves.toMatchObject({
      items: [{ number: 3, isCurrent: true }],
      nextCursor: "1",
    });
    await expect(json(snapshot)).resolves.toMatchObject({
      number: 2,
      currentRevisionNumber: 3,
      title: "Platform API architecture draft",
    });
    expect((await get(`${architecture}/revisions/9`)).status).toBe(404);
  });

  it("reads a saved document's revision by its ID too", async () => {
    const { items } = await json<{ items: { id: string }[] }>(
      await get(`${architecture}/revisions`),
    );

    await expect(
      json(await get(`${architecture}/revisions/${items[1]?.id}`)),
    ).resolves.toMatchObject({ number: 2, isCurrent: false });
  });

  it("keeps the revision a published draft replaces", async () => {
    const draft = `/projects/PLAT/document-drafts/project/${architectureId}`;

    const {
      draft: { token },
    } = await json<{ draft: { token: string } }>(
      await send("PUT", draft, {
        title: "New title",
        content: "New text",
        baseRevision: 3,
      }),
    );

    await send("POST", `${draft}/publish`, { token });

    await expect(
      json(await get(`${architecture}/revisions/4`)),
    ).resolves.toMatchObject({ title: "New title", isCurrent: true });
    await expect(
      json(await get(`${architecture}/revisions/3`)),
    ).resolves.toMatchObject({
      title: "Platform API architecture",
      isCurrent: false,
    });
  });

  it("checks read access for both kinds of documents", async () => {
    setPersona("viewer");

    expect((await get(mobile)).status).toBe(404);
    expect((await get(`${mobile}/revisions`)).status).toBe(404);
    expect((await get(`${mobile}/revisions/1`)).status).toBe(404);
    expect(
      (await get("/documents/MOB-DOC-1/revisions/1/human-approval-evidence"))
        .status,
    ).toBe(404);
  });

  it("keys human approval evidence by revision", async () => {
    const path = "/documents/PLAT-DOC-4/revisions";
    await expect(
      json(await get(`${path}/3/human-approval-evidence`)),
    ).resolves.toMatchObject({
      items: [
        { identifier: "D-00032-PLAT", outcomes: [{ answer: "approved" }] },
      ],
    });
    await expect(
      json(await get(`${path}/5/human-approval-evidence`)),
    ).resolves.toMatchObject({
      items: [{ identifier: "D-00041-PLAT", outcomes: [] }],
    });
    expect((await get(`${path}/9/human-approval-evidence`)).status).toBe(404);
  });
});
