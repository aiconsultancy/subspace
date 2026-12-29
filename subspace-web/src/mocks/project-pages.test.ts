import { describe, expect, it } from "vitest";

import { get, json } from "@/test/mock-requests.ts";

import { initiativeIds } from "./fixtures/people.ts";
import { setPersona } from "./state.ts";

const updates = `/api/v1/initiatives/${initiativeIds.platform}/daily-updates`;

interface UpdatePage {
  readonly items: readonly { readonly reportDate: string }[];
  readonly nextBefore: string | null;
}

describe("the mock initiative pages", () => {
  it("pages daily updates back in time by report date", async () => {
    const first = await json<UpdatePage>(await get(`${updates}?limit=10`));

    expect(first.items).toHaveLength(10);
    expect(first.nextBefore).toBe("2026-11-21");

    const older = await json<UpdatePage>(
      await get(`${updates}?limit=10&before=2026-11-21`),
    );

    expect(older.items.map((item) => item.reportDate)).toStrictEqual([
      "2026-11-20",
      "2026-11-19",
      "2026-11-18",
    ]);
    expect(older.nextBefore).toBeNull();
  });

  it.each(["0", "101", "ten"])("refuses the limit %s", async (limit) => {
    const response = await get(`${updates}?limit=${limit}`);

    expect(response.status).toBe(400);
  });

  it("keeps another initiative's updates from a viewer", async () => {
    setPersona("viewer");

    const response = await get(
      `/api/v1/initiatives/${initiativeIds.mobile}/daily-updates`,
    );

    expect(response.status).toBe(404);
  });

  it("lists initiatives with their path and the contributor's inherited role", async () => {
    setPersona("contributor");

    const page = await json<{
      items: readonly {
        name: string;
        path: readonly { name: string }[];
        access: { source: string } | null;
      }[];
    }>(await get("/api/v1/initiatives"));

    expect(
      page.items.map((item) => [
        item.name,
        item.path.map((step) => step.name),
        item.access?.source,
      ]),
    ).toStrictEqual([
      ["Platform launch", [], "direct"],
      ["Payments", ["Platform launch"], "inherited"],
      ["Mobile client", [], "direct"],
    ]);
  });
});

describe("the mock project and document pages", () => {
  it("counts a project's issues by state type", async () => {
    const page = await json<{
      groups: readonly { stateType: string; count: number }[];
    }>(
      await get(
        "/api/v1/issues/groups?project=PLAT&groupBy=stateType&limitPerGroup=0",
      ),
    );

    expect(page.groups.reduce((sum, group) => sum + group.count, 0)).toBe(23);
  });

  it("lists a project's trackers only", async () => {
    const page = await json<{ items: readonly { identifier: string }[] }>(
      await get("/api/v1/issues?project=PLAT&type=tracker"),
    );

    expect(page.items.map((item) => item.identifier)).toStrictEqual([
      "PLAT-20",
      "PLAT-1",
      "PLAT-7",
    ]);
  });

  it("lists revisions newest first, at most 200 a page as the API", async () => {
    const page = await json<{ items: readonly { number: number }[] }>(
      await get("/api/v1/documents/PLAT-DOC-4/revisions"),
    );

    expect(page.items.map((item) => item.number)).toStrictEqual([
      5, 4, 3, 2, 1,
    ]);
    expect(
      (await get("/api/v1/documents/PLAT-DOC-4/revisions?limit=200")).status,
    ).toBe(200);
    expect(
      (await get("/api/v1/documents/PLAT-DOC-4/revisions?limit=201")).status,
    ).toBe(400);
  });

  it("answers 404 for a revision the document does not have", async () => {
    expect((await get("/api/v1/documents/PLAT-DOC-4/revisions/9")).status).toBe(
      404,
    );
    expect(
      (await get("/api/v1/documents/PLAT-DOC-4/review-status?revision=9"))
        .status,
    ).toBe(404);
  });

  it("keeps another initiative's documents from a viewer", async () => {
    setPersona("viewer");

    expect((await get("/api/v1/documents/MOB-DOC-1")).status).toBe(404);
    expect((await get("/api/v1/document-references/project/MOB")).status).toBe(
      404,
    );
    expect((await get("/api/v1/documents/PLAT-DOC-4")).status).toBe(200);
  });
});
