import { describe, expect, it } from "vitest";

import { launchGuideId } from "@/mocks/fixtures/documents.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { onLive, setPersona } from "@/mocks/state.ts";
import { checklistId } from "@/test/document-by-id.ts";
import { call } from "@/test/mock-requests.ts";

import type { DocumentUse } from "@/integrations/documents/types.ts";

interface List {
  readonly items: readonly {
    readonly id: string;
    readonly title: string;
    readonly home: { readonly name: string };
  }[];
  readonly nextCursor: string | null;
  readonly totalCount: number;
  readonly version: number;
  readonly canChangeReferences: boolean;
}

const list = "/document-references/issue/PLAT-12";
const archivedId = "00000000-0000-4000-8000-000000000903";
const mobileId = "00000000-0000-4000-8000-000000000904";
const platform = projects.find(({ key }) => key === "PLAT")?.id ?? "";

async function titles(path: string) {
  const { body } = await call<List>(path);

  return body.items.map(({ title }) => title);
}

describe("the documents a person can link", () => {
  it("searches titles and text, leaving out archived documents", async () => {
    await expect(titles("/documents?q=SUPPORT%20ROTA")).resolves.toStrictEqual([
      "Release checklist",
    ]);
    await expect(call("/documents?q=support%20rota")).resolves.toMatchObject({
      body: {
        items: [
          {
            snippet:
              "- [ ] Load test the session store - [x] Agree the support rota - [x] Try the update stream behind the office proxy (PLAT-31) - [ ] Tell integrators when their…",
          },
        ],
      },
    });
    await expect(titles("/documents?q=replaced")).resolves.toStrictEqual([]);
    await expect(
      titles("/documents?q=replaced&includeArchived=true"),
    ).resolves.toStrictEqual(["Old onboarding notes"]);
  });

  it("keeps to one home, sorts by title and applies the page limit", async () => {
    await expect(
      titles(`/documents?homeKind=project&homeId=${platform}&sort=title`),
    ).resolves.toStrictEqual([
      "Platform API architecture",
      "Release checklist",
    ]);

    const { body } = await call<List>("/documents?limit=1");

    expect(body).toMatchObject({
      items: [{ title: "Receipts that do not arrive", snippet: null }],
      nextCursor: "1",
      totalCount: 16,
    });
    expect((await call("/documents?limit=201")).status).toBe(400);
  });

  it("shows only documents whose home the person can open", async () => {
    setPersona("viewer");

    await expect(titles("/documents?sort=title")).resolves.toStrictEqual([
      "Billing questions: a guide for support",
      "Customer portal brief",
      "How billing fits together",
      "How the sum is worked out",
      "Launch guide for teams that move to the new platform",
      "Launch principles",
      "Part-month charges",
      "Platform API architecture",
      "Receipts that do not arrive",
      "Refunds and credit notes",
      "Release checklist",
      "The same words in Portuguese",
      "What the invoice says when a customer changes plan twice in the same month",
      "When to give a credit note",
      "Who can approve a refund",
    ]);
  });
});

describe("what a project or an issue links to", () => {
  it.each(["project/PLAT", "issue/PLAT-12"])(
    "searches titles and text with q, and only titles with query: %s",
    async (host) => {
      const found = async (query: string) =>
        titles(`/document-references/${host}?${query}`);

      // "Replaced" is in the text of the archived notes, and in no title.
      await expect(found("q=REPLACED")).resolves.toStrictEqual([
        "Old onboarding notes",
      ]);
      await expect(found("query=replaced")).resolves.toStrictEqual([]);
      await expect(found("query=%20API%20")).resolves.toStrictEqual([
        "Platform API architecture",
      ]);
      await expect(found("q=replaced&query=api")).resolves.toStrictEqual([
        "Old onboarding notes",
      ]);
    },
  );
});

describe("an issue's linked documents", () => {
  it("lists them, archived ones included, with who may change them", async () => {
    const { body } = await call<List>(`${list}?sort=title&limit=2`);

    expect(body).toMatchObject({
      items: [
        { id: launchGuideId, home: { kind: "initiative" } },
        { id: archivedId, home: { name: "Platform API" } },
      ],
      nextCursor: "2",
      totalCount: 3,
      canChangeReferences: true,
    });
    expect((await call(`${list}?limit=0`)).status).toBe(400);

    setPersona("viewer");
    expect((await call<List>(list)).body.canChangeReferences).toBe(false);
    expect((await call("/document-references/issue/MOB-1")).status).toBe(404);
  });

  it("links and unlinks in one change of the issue's version, and says so on the live stream", async () => {
    const heard: unknown[] = [];

    onLive(({ event, data }) => heard.push([event, data["action"]]));

    const { version } = (await call<List>(list)).body;
    const documentIds = [checklistId, mobileId];

    const change = async (action: string, at: number) =>
      call(`${list}/${action}`, {
        method: "POST",
        body: { version: at, documentIds },
      });

    await expect(change("add", version)).resolves.toMatchObject({
      status: 200,
      body: { version: version + 1, outcome: "updated" },
    });
    await expect(change("add", version + 1)).resolves.toMatchObject({
      body: { version: version + 1, outcome: "unchanged" },
    });
    await expect(titles(list)).resolves.toHaveLength(5);
    await expect(change("remove", version + 1)).resolves.toMatchObject({
      body: { version: version + 2, outcome: "updated" },
    });
    expect(heard).toStrictEqual([
      ["issueChanged", "issueUpdated"],
      ["issueChanged", "issueUpdated"],
    ]);
  });

  it("refuses what the API refuses", async () => {
    const { version } = (await call<List>(list)).body;

    const add = async (documentIds: readonly string[], at = version) =>
      call(`${list}/add`, {
        method: "POST",
        body: { version: at, documentIds },
      });

    expect((await add([])).status).toBe(400);
    await expect(add([checklistId], version - 1)).resolves.toMatchObject({
      status: 409,
      body: { currentVersion: version },
    });
    await expect(add([archivedId])).resolves.toMatchObject({
      status: 400,
      body: {
        errors: { documentIds: ["Unarchive a document before linking it."] },
      },
    });
    await expect(add([platform])).resolves.toMatchObject({
      status: 404,
      body: { detail: "A document was not found." },
    });

    setPersona("viewer");
    expect((await add([checklistId])).status).toBe(403);
  });
});

describe("where a document is used", () => {
  it("lists its issues and projects, only those the person can open", async () => {
    const path = `/documents/${webDocumentIds.brief}/references`;

    const labels = async () => {
      const { body } = await call<{ items: DocumentUse[] }>(path);

      return body.items.map(({ label }) => label);
    };

    await expect(labels()).resolves.toStrictEqual([
      "WEB-1: Self-service billing",
      "WEB-3: Let customers change plan without contacting support",
      "WEB-10: Usage customers can follow",
      "WEB-19: Move the first 1,000 customers to the new Billing pages",
      "WEB-24: Compare three ways to take card payments",
      "Mobile app",
      "Customer portal",
    ]);

    setPersona("viewer");
    await expect(labels()).resolves.not.toContain("Mobile app");
    expect((await call(`/documents/${mobileId}/references`)).status).toBe(404);
    expect((await call(`${path}?limit=201`)).status).toBe(400);
  });
});
