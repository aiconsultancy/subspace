import { describe, expect, it } from "vitest";

import {
  architectureId,
  issueDocumentIds,
} from "@/mocks/fixtures/documents.ts";
import { setPersona } from "@/mocks/state.ts";
import { get, json, send } from "@/test/mock-requests.ts";

import type { DraftState } from "@/integrations/documents/types.ts";

const path = `/projects/PLAT/document-drafts/project/${architectureId}`;
const body = { title: "Private", content: "Draft text", baseRevision: 3 };

describe("document draft endpoints", () => {
  it("checks project, document kind, archives and edit access on every operation", async () => {
    expect((await get(path.replace("PLAT", "MOB"))).status).toBe(404);
    expect((await get(path.replace("/project/", "/issue/"))).status).toBe(404);
    expect(
      (
        await get(
          `/projects/PLAT/document-drafts/issue/${issueDocumentIds.platDoc2}`,
        )
      ).status,
    ).toBe(404);
    setPersona("viewer");
    expect((await get(path)).status).toBe(404);
    expect((await send("PUT", path, body)).status).toBe(404);
  });

  it("limits the title and body", async () => {
    expect(
      (await send("PUT", path, { ...body, title: "a".repeat(201) })).status,
    ).toBe(400);
    expect(
      (await send("PUT", path, { ...body, content: "a".repeat(200_001) }))
        .status,
    ).toBe(400);
    expect(
      (await send("PUT", path, { ...body, content: "a".repeat(200_000) }))
        .status,
    ).toBe(200);
  });

  it("rotates tokens and isolates authors", async () => {
    const first = await json<DraftState>(await send("PUT", path, body));
    const token = first.draft?.token;

    const second = await json<DraftState>(
      await send("PUT", path, { ...body, token }),
    );

    expect(second.draft?.token).not.toBe(token);
    expect((await send("POST", `${path}/discard`, { token })).status).toBe(409);
    expect((await send("POST", `${path}/publish`, { token })).status).toBe(409);
    setPersona("contributor");
    await expect(json<DraftState>(await get(path))).resolves.toStrictEqual({
      latestRevision: 3,
      draft: null,
    });
  });
});
