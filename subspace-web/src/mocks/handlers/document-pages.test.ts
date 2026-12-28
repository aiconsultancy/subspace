import { describe, expect, it } from "vitest";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { projects } from "@/mocks/fixtures/projects.ts";
import { supportPageIds, webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type {
  DocumentListItem,
  ProjectDocument,
} from "@/integrations/documents/types.ts";

const mobilePlanId = "00000000-0000-4000-8000-000000000904";

interface Page {
  readonly items: readonly DocumentListItem[];
  readonly nextCursor: string | null;
}

interface Saved {
  readonly document: ProjectDocument;
  readonly outcome: string;
}

const projectId = (key: string) =>
  projects.find((project) => project.key === key)?.id ?? "";

const listOf = (key: string) =>
  `/documents?homeKind=project&homeId=${projectId(key)}&sort=position`;

const portal = listOf("WEB");
const below = (id: string) => `/documents?parentId=${id}&sort=position`;

async function titles(path: string) {
  const { body } = await call<Page>(path);

  return body.items.map(({ title }) => title);
}

async function move(
  id: string,
  body: { parentId: string | null; position?: object; version?: number },
) {
  const { body: current } = await call<ProjectDocument>(`/documents/${id}`);

  return call<Saved & { errors?: object }>(`/documents/${id}/parent`, {
    method: "PUT",
    body: { version: current.version, ...body },
  });
}

const archive = async (id: string, choice = "") =>
  call<ProjectDocument & { errors?: object }>(
    `/documents/${id}/archive${choice}`,
    { method: "POST" },
  );

const unarchive = async (id: string) =>
  call<ProjectDocument>(`/documents/${id}/unarchive`, { method: "POST" });

const create = async (body: object) =>
  call<Saved & { detail?: string; errors?: object }>("/documents", {
    method: "POST",
    body,
  });

const refusal = ({
  status,
  body,
}: {
  readonly status: number;
  readonly body: { readonly errors?: object };
}) => [status, body.errors];

describe("the mock's list of pages", () => {
  it("lists a home's pages at the top or below a parent, in their set order, a page at a time", async () => {
    await expect(
      titles(`${portal}&parentId=none&limit=2`),
    ).resolves.toStrictEqual([
      "Customer portal brief",
      "How billing fits together",
    ]);

    const { body } = await call<Page>(
      `${portal}&parentId=none&limit=2&cursor=2`,
    );

    expect(body).toMatchObject({
      items: [{ id: webDocumentIds.supportGuide, childCount: 3 }],
      nextCursor: null,
    });
    await expect(
      titles(below(webDocumentIds.supportGuide)),
    ).resolves.toStrictEqual([
      "Part-month charges",
      "Refunds and credit notes",
      "Receipts that do not arrive",
    ]);
    await expect(titles(portal)).resolves.toHaveLength(11);
    expect((await call(`${portal}&limit=201`)).status).toBe(400);
  });

  it("searches the pages below a parent, and shows where each one matches", async () => {
    const { body } = await call<Page>(
      `${below(webDocumentIds.supportGuide)}&q=credit`,
    );

    expect(body.items).toMatchObject([
      {
        id: supportPageIds.refunds,
        snippet: expect.stringMatching(/credit/iu),
      },
    ]);
  });

  it("leaves out archived pages unless they are asked for", async () => {
    const platform = listOf("PLAT");

    await expect(titles(platform)).resolves.not.toContain(
      "Old onboarding notes",
    );
    await expect(titles(`${platform}&includeArchived=true`)).resolves.toContain(
      "Old onboarding notes",
    );
  });

  it("holds only the pages of projects that the person can read", async () => {
    await expect(titles(listOf("MOB"))).resolves.toHaveLength(1);
    setPersona("viewer");
    await expect(titles(listOf("MOB"))).resolves.toStrictEqual([]);
    expect((await call(`/documents/${mobilePlanId}`)).status).toBe(404);
    expect((await move(mobilePlanId, { parentId: null })).status).toBe(404);
    expect((await archive(mobilePlanId)).status).toBe(404);
  });

  it("gives a page its path and its number of child pages", async () => {
    const { body } = await call<ProjectDocument>(
      `/documents/${supportPageIds.sum}`,
    );

    expect(body).toMatchObject({
      path: [
        {
          id: webDocumentIds.supportGuide,
          title: "Billing questions: a guide for support",
        },
        { id: supportPageIds.partMonth, title: "Part-month charges" },
      ],
      childCount: 1,
    });
  });
});

describe("creating a page in the mock", () => {
  it("adds a page at the end of its parent's children, in the parent's home", async () => {
    const { status, body } = await create({
      title: " Late fees ",
      parentId: supportPageIds.refunds,
    });

    expect(status).toBe(201);
    expect(body).toMatchObject({
      outcome: "created",
      document: {
        title: "Late fees",
        content: "",
        revisionNumber: 1,
        parentId: supportPageIds.refunds,
        home: { kind: "project", name: "Customer portal" },
      },
    });
    await expect(titles(below(supportPageIds.refunds))).resolves.toStrictEqual([
      "When to give a credit note",
      "Who can approve a refund",
      "Late fees",
    ]);
  });

  it("refuses a title, a type, a home or a level that does not fit", async () => {
    const home = { kind: "project", projectId: projectId("WEB") };

    const refused = await Promise.all([
      create({ title: " ", home }),
      create({ title: "x".repeat(201), home }),
      create({ title: "Notes", home, documentTypeId: architectureId }),
      create({ title: "Notes" }),
      create({ title: "Notes", parentId: supportPageIds.portuguese }),
    ]);

    expect(refused.map(refusal)).toStrictEqual([
      [400, { title: ["Use 1 to 200 characters on one line."] }],
      [400, { title: ["Use 1 to 200 characters on one line."] }],
      [
        400,
        {
          documentTypeId: [
            "Choose an active document type in this organisation.",
          ],
        },
      ],
      [400, { home: ["Choose a project or an initiative."] }],
      [400, { parentId: ["Documents can be nested up to five levels."] }],
    ]);
  });

  it("is for the project's lead or an administrator, in an active project", async () => {
    const input = (key: string) => ({
      title: "Notes",
      home: { kind: "project", projectId: projectId(key) },
    });

    expect((await create(input("LEG"))).status).toBe(409);
    setPersona("contributor");
    expect((await create(input("MOB"))).status).toBe(201);
    await expect(create(input("WEB"))).resolves.toMatchObject({
      status: 403,
      body: {
        detail:
          "Project documents require the project lead or an organisation admin.",
      },
    });
  });
});

describe("moving a page in the mock", () => {
  it("puts a page last under its new parent, or where the position says", async () => {
    const { refunds, creditNotes } = supportPageIds;

    await move(webDocumentIds.brief, { parentId: refunds });
    await expect(titles(below(refunds))).resolves.toStrictEqual([
      "When to give a credit note",
      "Who can approve a refund",
      "Customer portal brief",
    ]);
    await move(webDocumentIds.brief, {
      parentId: refunds,
      position: { before: creditNotes },
    });
    await expect(titles(below(refunds))).resolves.toStrictEqual([
      "Customer portal brief",
      "When to give a credit note",
      "Who can approve a refund",
    ]);
    await move(webDocumentIds.brief, {
      parentId: refunds,
      position: { after: creditNotes },
    });
    await expect(titles(below(refunds))).resolves.toStrictEqual([
      "When to give a credit note",
      "Customer portal brief",
      "Who can approve a refund",
    ]);
    await move(webDocumentIds.brief, {
      parentId: null,
      position: { at: "last" },
    });
    await expect(titles(`${portal}&parentId=none`)).resolves.toStrictEqual([
      "How billing fits together",
      "Billing questions: a guide for support",
      "Customer portal brief",
    ]);
  });

  it("refuses a loop, a sixth level, another home and a stranger as a neighbour", async () => {
    const { partMonth, twoChanges, refunds, creditNotes } = supportPageIds;

    const refused = [
      await move(partMonth, { parentId: twoChanges }),
      await move(partMonth, { parentId: refunds }),
      await move(partMonth, { parentId: architectureId }),
      await move(partMonth, {
        parentId: webDocumentIds.supportGuide,
        position: { before: creditNotes },
      }),
    ];

    expect(refused.map(refusal)).toStrictEqual([
      [400, { parentId: ["This parent would create a loop."] }],
      [400, { parentId: ["Documents can be nested up to five levels."] }],
      [
        400,
        {
          parentId: ["Choose a parent in the same project or initiative home."],
        },
      ],
      [400, { position: ["Choose another document in this sibling list."] }],
    ]);
  });

  it("refuses an old version, and changes nothing when the page is already there", async () => {
    await expect(
      move(webDocumentIds.brief, {
        parentId: webDocumentIds.supportGuide,
        version: 1,
      }),
    ).resolves.toMatchObject({ status: 409, body: { currentVersion: 2 } });
    await expect(
      move(webDocumentIds.brief, { parentId: null }),
    ).resolves.toMatchObject({
      status: 200,
      body: { outcome: "unchanged", document: { version: 2 } },
    });
  });

  it("is for anyone who can save, and not for a viewer", async () => {
    setPersona("contributor");
    await expect(
      move(webDocumentIds.brief, { parentId: null, position: { at: "last" } }),
    ).resolves.toMatchObject({ status: 200, body: { outcome: "updated" } });
    setPersona("viewer");
    expect((await move(webDocumentIds.brief, { parentId: null })).status).toBe(
      403,
    );
  });
});

describe("archiving a page in the mock", () => {
  it("asks what should happen to child pages", async () => {
    await expect(archive(supportPageIds.refunds)).resolves.toMatchObject({
      status: 409,
      body: {
        errors: {
          children: [
            "This document has active children. Send children=archive or children=moveUp.",
          ],
        },
      },
    });
    await expect(titles(below(supportPageIds.refunds))).resolves.toHaveLength(
      2,
    );
  });

  it("moves the child pages up into the page's place, in their order", async () => {
    await archive(supportPageIds.refunds, "?children=moveUp");
    await expect(
      titles(below(webDocumentIds.supportGuide)),
    ).resolves.toStrictEqual([
      "Part-month charges",
      "When to give a credit note",
      "Who can approve a refund",
      "Receipts that do not arrive",
    ]);
  });

  it("moves an archived child page up too, so that it can come back there", async () => {
    await archive(supportPageIds.creditNotes);
    await archive(supportPageIds.refunds, "?children=moveUp");

    const { body } = await unarchive(supportPageIds.creditNotes);

    expect(body).toMatchObject({
      archivedAt: null,
      parentId: webDocumentIds.supportGuide,
    });
  });

  it("archives every page below with it", async () => {
    const { body } = await archive(
      supportPageIds.partMonth,
      "?children=archive",
    );

    expect(body.archivedAt).not.toBeNull();

    const { body: deepest } = await call<ProjectDocument>(
      `/documents/${supportPageIds.portuguese}`,
    );

    expect(deepest.archivedAt).not.toBeNull();
    await expect(
      titles(below(webDocumentIds.supportGuide)),
    ).resolves.not.toContain("Part-month charges");
  });

  it("is for the project's lead or an administrator", async () => {
    setPersona("contributor");

    expect((await archive(webDocumentIds.brief)).status).toBe(403);
    expect((await archive(mobilePlanId)).status).toBe(200);
  });
});

describe("unarchiving a page in the mock", () => {
  const { partMonth, sum } = supportPageIds;
  const guide = webDocumentIds.supportGuide;

  it("puts the page back in its place, and leaves the pages below archived", async () => {
    const before = await titles(below(guide));

    await archive(partMonth, "?children=archive");

    const { body } = await unarchive(partMonth);

    expect(body).toMatchObject({
      archivedAt: null,
      parentId: guide,
      childCount: 0,
    });
    await expect(titles(below(guide))).resolves.toStrictEqual(before);
  });

  it("puts it last at the top while the page above it is archived", async () => {
    await archive(partMonth, "?children=archive");

    const { body } = await unarchive(sum);

    expect(body).toMatchObject({ archivedAt: null, parentId: null, path: [] });
    expect((await titles(`${portal}&parentId=none`)).at(-1)).toBe(
      "How the sum is worked out",
    );
  });

  it("changes nothing for an active page", async () => {
    const { body: before } = await call<ProjectDocument>(
      `/documents/${webDocumentIds.brief}`,
    );

    await expect(unarchive(webDocumentIds.brief)).resolves.toMatchObject({
      status: 200,
      body: { version: before.version },
    });
  });

  it("is for the project's lead or an administrator", async () => {
    await archive(webDocumentIds.brief);
    setPersona("contributor");
    expect((await unarchive(webDocumentIds.brief)).status).toBe(403);
    expect((await unarchive(mobilePlanId)).status).toBe(200);
  });
});
