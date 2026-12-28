import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { architectureId } from "@/mocks/fixtures/documents.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { supportPageIds } from "@/mocks/fixtures/web/ids.ts";
import { server } from "@/test/msw-server.ts";
import { createTestServices, signInAs } from "@/test/services.ts";

import {
  fetchDocument,
  fetchDocuments,
  fetchLinkedDocumentPage,
  fetchProjectDocument,
  fetchProjectDocuments,
  fetchProjectRevision,
  fetchProjectRevisions,
  fetchRevision,
  fetchRevisions,
} from "./api.ts";

const issueDocument = "PLAT-DOC-4";
const notFound = { kind: "notFound", status: 404 };
const { signal } = new AbortController();
const { refunds } = supportPageIds;

async function client() {
  const services = createTestServices();

  await signInAs(services);

  return services.api;
}

describe("a project's documents", () => {
  it("asks for one page by title, from the cursor", async () => {
    const asked: URL[] = [];

    server.use(
      http.get("*/api/v1/document-references/:kind/:project", ({ request }) => {
        asked.push(new URL(request.url));

        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );

    await fetchLinkedDocumentPage(
      await client(),
      { targetKind: "project", targetId: "PLAT" },
      { limit: "20", cursor: "next" },
    );

    expect(
      asked.map(({ pathname, searchParams }) => [
        pathname,
        Object.fromEntries(searchParams),
      ]),
    ).toStrictEqual([
      [
        "/api/v1/document-references/project/PLAT",
        { limit: "20", cursor: "next", sort: "title" },
      ],
    ]);
  });

  it("reads every one, archived ones included, in title order", async () => {
    const documents = await fetchProjectDocuments(await client(), "PLAT");

    expect(
      documents.map(({ title, archivedAt }) => [title, archivedAt !== null]),
    ).toStrictEqual([
      ["Old onboarding notes", true],
      ["Platform API architecture", false],
      ["Release checklist", false],
    ]);
  });

  it("reads one by its ID, with its revisions", async () => {
    const api = await client();

    await expect(
      fetchProjectDocument(api, architectureId),
    ).resolves.toMatchObject({
      title: "Platform API architecture",
      revisionNumber: 3,
    });

    const revisions = await fetchProjectRevisions(api, architectureId, signal);

    expect(revisions.map(({ number }) => number)).toStrictEqual([3, 2, 1]);
    await expect(
      fetchProjectRevision(api, architectureId, 2, signal),
    ).resolves.toMatchObject({
      number: 2,
      title: "Platform API architecture draft",
      savedBy: { userId: people.rui.id },
      currentRevisionNumber: 3,
    });
    await expect(
      fetchProjectRevision(api, architectureId, 9, signal),
    ).rejects.toMatchObject(notFound);
  });
});

describe("documents of the other kind", () => {
  it("does not take a project's document for an issue document", async () => {
    const api = await client();

    await expect(fetchDocument(api, architectureId)).rejects.toMatchObject(
      notFound,
    );
    await expect(fetchRevisions(api, architectureId)).resolves.toStrictEqual(
      [],
    );
    await expect(fetchRevision(api, architectureId, 3)).rejects.toMatchObject(
      notFound,
    );
  });

  it("does not take an issue document for a project's document", async () => {
    const api = await client();

    await expect(
      fetchProjectDocument(api, issueDocument),
    ).rejects.toMatchObject(notFound);
    await expect(
      fetchProjectRevisions(api, issueDocument, signal),
    ).resolves.toStrictEqual([]);
    await expect(
      fetchProjectRevision(api, issueDocument, 5, signal),
    ).rejects.toMatchObject(notFound);
  });
});

describe("a tree of pages", () => {
  it("reads every page of a list, in its set order", async () => {
    const asked: Record<string, string>[] = [];

    const page = (id: string, nextCursor: string | null, once: boolean) =>
      http.get(
        "*/api/v1/documents",
        ({ request }) => {
          asked.push(Object.fromEntries(new URL(request.url).searchParams));

          return HttpResponse.json({ items: [{ id }], nextCursor });
        },
        { once },
      );

    server.use(page("first", "second", true), page("second", null, false));

    await expect(
      fetchDocuments(await client(), { parentId: refunds }),
    ).resolves.toStrictEqual({
      items: [{ id: "first" }, { id: "second" }],
      more: false,
    });
    expect(asked).toStrictEqual([
      { parentId: refunds, limit: "200", sort: "position" },
      {
        parentId: refunds,
        limit: "200",
        sort: "position",
        cursor: "second",
      },
    ]);
  });
});
