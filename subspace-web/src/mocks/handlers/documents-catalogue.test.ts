import { describe, expect, it } from "vitest";

import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type {
  ProjectDocumentSummary,
  ProjectIssueDocumentSummary,
} from "@/integrations/documents/types.ts";

type Page<Item = ProjectIssueDocumentSummary> = {
  items: Item[];
  nextCursor: string | null;
};

describe("mock document catalogue", () => {
  it("searches issue document references in a readable project and applies the page limit", async () => {
    const first = await call<Page>(
      "/projects/PLAT/issue-documents?q=PLAT-12&limit=1",
    );

    expect(first).toMatchObject({
      status: 200,
      body: { items: [{ issueReference: "PLAT-12" }], nextCursor: "1" },
    });

    const next = await call<Page>(
      "/projects/PLAT/issue-documents?q=PLAT-12&limit=1&cursor=1",
    );

    expect(next.body.items).toHaveLength(1);
    expect(next.body.items[0]?.reference).not.toBe(
      first.body.items[0]?.reference,
    );
    expect(next.body.nextCursor).toBeNull();
    expect((await call("/projects/PLAT/issue-documents?limit=0")).status).toBe(
      400,
    );
  });

  it("searches a project's documents by title and text, sorts them and applies the page limit", async () => {
    const list = "/document-references/project/PLAT";

    const titles = async (query: string) => {
      const { body } = await call<Page<ProjectDocumentSummary>>(list + query);

      return body.items.map(({ title }) => title);
    };

    await expect(titles("")).resolves.toStrictEqual([
      "Platform API architecture",
      "Release checklist",
      "Old onboarding notes",
    ]);
    await expect(titles("?sort=title&limit=2")).resolves.toStrictEqual([
      "Old onboarding notes",
      "Platform API architecture",
    ]);
    await expect(titles("?q=RELEASE")).resolves.toStrictEqual([
      "Release checklist",
      "Old onboarding notes",
    ]);
    expect((await call(`${list}?limit=201`)).status).toBe(400);
  });

  it("rejects a project outside this person's access", async () => {
    setPersona("viewer");

    expect((await call("/document-references/project/MOB")).status).toBe(404);
    expect((await call("/projects/MOB/issue-documents")).status).toBe(404);
  });

  it("has an initiative's document, which no project uses, for people in the initiative", async () => {
    const path = "/documents/00000000-0000-4000-8000-000000000905";

    await expect(call(path)).resolves.toMatchObject({
      body: {
        title: "Launch principles",
        home: { kind: "initiative", name: "Platform launch" },
      },
    });
    await expect(call(`${path}/references`)).resolves.toMatchObject({
      body: { items: [], nextCursor: null, totalCount: 0 },
    });
    await expect(call(`${path}/revisions`)).resolves.toMatchObject({
      body: { items: [{ number: 1, isCurrent: true }] },
    });
    setPersona("one-project");
    await expect(call(path)).resolves.toMatchObject({
      status: 404,
    });
    expect((await call(`${path}/references`)).status).toBe(404);
  });

  it("names the project that uses a document, a page at a time", async () => {
    const path = "/documents/00000000-0000-4000-8000-000000000902/references";

    await expect(call(path)).resolves.toMatchObject({
      status: 200,
      body: {
        items: [{ target: { kind: "project" }, label: "Platform API" }],
        nextCursor: null,
        totalCount: 1,
      },
    });
    expect((await call(`${path}?limit=0`)).status).toBe(400);
  });
});
