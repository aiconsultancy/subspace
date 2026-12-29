import { describe, expect, it } from "vitest";

import {
  architectureId,
  launchGuideId,
  mobilePlanId,
} from "@/mocks/fixtures/documents.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, request } from "@/test/mock-requests.ts";

import type { DocumentListItem } from "@/integrations/documents/types.ts";

const { billing, brief, supportGuide } = webDocumentIds;

async function favourites(query = "") {
  const { body } = await call<{
    readonly items: readonly DocumentListItem[];
    readonly nextCursor: string | null;
    readonly totalCount: number;
  }>(`/me/document-favourites${query}`);

  return { ...body, ids: body.items.map(({ id }) => id) };
}

const set = async (id: string, position?: Record<string, unknown>) =>
  request(`/me/document-favourites/${id}`, {
    method: "PUT",
    body: position && { position },
  });

describe("the mock's favourites", () => {
  it("are the person's own, in their order, a page at a time", async () => {
    expect((await favourites()).ids).toStrictEqual([
      billing,
      launchGuideId,
      mobilePlanId,
    ]);

    const page = await favourites("?limit=2");

    expect(page).toMatchObject({
      ids: [billing, launchGuideId],
      nextCursor: "2",
      totalCount: 3,
    });
    setPersona("contributor");
    expect((await favourites()).ids).toStrictEqual([]);
  });

  it("leave out a document that the person can no longer read", async () => {
    setPersona("viewer");

    expect((await favourites()).ids).toStrictEqual([supportGuide]);
    expect((await set(mobilePlanId)).status).toBe(404);
  });

  it("take a new one at the end, and keep the place of one that is there", async () => {
    expect((await set(brief)).status).toBe(204);
    await set(billing);

    expect((await favourites()).ids).toStrictEqual([
      billing,
      launchGuideId,
      mobilePlanId,
      brief,
    ]);
  });

  it.each([
    [{ before: launchGuideId }, [billing, mobilePlanId, launchGuideId]],
    [{ at: "first" }, [mobilePlanId, billing, launchGuideId]],
    [{ after: billing }, [billing, mobilePlanId, launchGuideId]],
    [{ at: "last" }, [billing, launchGuideId, mobilePlanId]],
  ])("move one to %o", async (position, order) => {
    expect((await set(mobilePlanId, position)).status).toBe(204);
    expect((await favourites()).ids).toStrictEqual(order);
  });

  it("refuse a place beside one that is no favourite", async () => {
    const response = await set(billing, { before: architectureId });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      errors: { position: ["Choose another document in your favourites."] },
    });
  });

  it("refuse a place beside one that the person can no longer read", async () => {
    setPersona("viewer");
    expect((await set(brief, { after: mobilePlanId })).status).toBe(400);
    expect((await favourites()).ids).toStrictEqual([supportGuide]);
  });

  it("let one go, and again without a complaint", async () => {
    const remove = async () =>
      request(`/me/document-favourites/${billing}`, { method: "DELETE" });

    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(204);
    expect((await favourites()).ids).toStrictEqual([
      launchGuideId,
      mobilePlanId,
    ]);
  });
});
