import { describe, expect, it } from "vitest";

import { customTypeIds } from "@/mocks/fixtures/document-types.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

interface Page {
  readonly items: readonly components["schemas"]["IssueDocumentSummary"][];
}

const design = "3b61358d-3406-430e-a465-3777605abe2b";

async function list(issue: string, query = "") {
  return call<Page>(`/issues/${issue}/issue-documents${query}`);
}

async function references(issue: string, query = "") {
  const { body } = await list(issue, query);

  return body.items.map(({ reference }) => reference);
}

describe("the mock of an issue's documents", () => {
  it("gives them in the shape that project documents have", async () => {
    const { status, body } = await list("WEB-3");

    expect(status).toBe(200);
    expect(body.items).not.toHaveLength(0);

    for (const item of body.items) {
      const { body: document } = await call(`/documents/${item.reference}`);

      expect(document).toMatchObject({
        id: item.id,
        title: item.title,
        revision: item.revisionNumber,
        updatedAt: item.lastSavedAt,
        archived: false,
      });
    }
  });

  it("lists the newest first, and archived ones on request", async () => {
    const created = (await list("WEB-3")).body.items.map(
      ({ createdAt }) => createdAt,
    );

    expect(created).toStrictEqual(created.toSorted().toReversed());
    await expect(references("PLAT-12")).resolves.toStrictEqual(["PLAT-DOC-4"]);
    await expect(
      references("PLAT-12", "?includeArchived=true"),
    ).resolves.toStrictEqual(["PLAT-DOC-4", "PLAT-DOC-2"]);
  });

  it("filters by type, in any letter case, and by the title or text", async () => {
    await expect(
      references("WEB-3", `?systemTypeId=${design.toUpperCase()}`),
    ).resolves.toStrictEqual(["WEB-DOC-1"]);
    await expect(
      references("WEB-3", `?customSubtypeId=${customTypeIds.releasePlan}`),
    ).resolves.toStrictEqual([]);
    await expect(
      references("WEB-3", "?q=%20ONE%20REQUEST%20MOVES%20"),
    ).resolves.toStrictEqual(["WEB-DOC-2"]);
    await expect(references("WEB-3", "?q=no+such+words")).resolves.toHaveLength(
      0,
    );
  });

  it.each([
    ["systemTypeId", customTypeIds.releasePlan],
    ["systemTypeId", "design"],
    ["customSubtypeId", "Runbook"],
    ["q", "a".repeat(201)],
  ])("refuses the %s %j, as the API's schema does", async (field, value) => {
    await expect(list("WEB-3", `?${field}=${value}`)).resolves.toMatchObject({
      status: 400,
      body: { errors: { [field]: [expect.any(String)] } },
    });
  });

  it.each(["?type=design", "?q=one&q=two", "?limit=5&limit=5"])(
    "refuses an unknown or repeated parameter in %s",
    async (query) => {
      await expect(list("WEB-3", query)).resolves.toMatchObject({
        status: 400,
        body: { errors: { query: [expect.any(String)] } },
      });
    },
  );

  it("takes true or false for archived documents, and nothing else", async () => {
    await expect(
      references("PLAT-12", "?includeArchived=false"),
    ).resolves.toStrictEqual(["PLAT-DOC-4"]);
    await expect(list("PLAT-12", "?includeArchived=1")).resolves.toMatchObject({
      status: 400,
    });
  });

  it("pages with a limit from 1 to 200, and 20 by default", async () => {
    const [first, second] = await references("WEB-3");

    const page = await call<{ nextCursor: string }>(
      "/issues/WEB-3/issue-documents?limit=1",
    );

    await expect(references("WEB-3", "?limit=1")).resolves.toStrictEqual([
      first,
    ]);
    await expect(
      references("WEB-3", `?limit=1&cursor=${page.body.nextCursor}`),
    ).resolves.toStrictEqual([second]);
    await expect(list("WEB-3", "?limit=201")).resolves.toMatchObject({
      status: 400,
      body: { detail: "Use a limit from 1 to 200 (default 20)." },
    });
  });

  it("answers 404 for an issue that is missing or out of reach", async () => {
    await expect(list("WEB-999")).resolves.toMatchObject({ status: 404 });
    await expect(list("MOB-3")).resolves.toMatchObject({ status: 200 });

    setPersona("viewer");

    await expect(list("MOB-3")).resolves.toMatchObject({ status: 404 });
  });
});
