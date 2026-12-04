import { afterEach, describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { setPersona } from "@/mocks/state.ts";

import { resetIssueStore } from "./issues-store.ts";

async function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);

  headers.set("Authorization", "Bearer mock");

  if (init.body !== undefined) headers.set("Content-Type", "application/json");

  return fetch(new URL(`/api/v1${path}`, globalThis.location.origin), {
    ...init,
    headers,
  });
}

async function json<T>(path: string, init: RequestInit = {}) {
  const response = await call(path, init);

  return { status: response.status, body: (await response.json()) as T };
}

interface Row {
  readonly identifier: string;
  readonly version: number;
  readonly state: { readonly name: string };
}

interface Page {
  readonly items: readonly Row[];
  readonly nextCursor: string | null;
}

const keys = (page: Page) => page.items.map((item) => item.identifier);

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];

  if (item === undefined) throw new Error(`Nothing at ${String(index)}`);

  return item;
}

describe("the issue mock", () => {
  afterEach(() => {
    resetIssueStore();
  });

  it("keeps issues to the persona's projects", async () => {
    setPersona("viewer");

    const { body } = await json<Page>("/issues?limit=200");

    expect(keys(body).some((key) => key.startsWith("MOB-"))).toBe(false);
    expect(keys(body)).toContain("PLAT-31");
  });

  it("filters by assignee, state type and search", async () => {
    setPersona("contributor");

    const mine = await json<Page>("/issues?assignee=me&project=PLAT");

    expect(keys(mine.body).toSorted()).toStrictEqual([
      "PLAT-12",
      "PLAT-40",
      "PLAT-9",
    ]);

    const backlog = await json<Page>(
      "/issues?project=PLAT&stateType=backlog&order=manual",
    );

    expect(keys(backlog.body)).toStrictEqual([
      "PLAT-6",
      "PLAT-20",
      "PLAT-21",
      "PLAT-22",
    ]);

    const found = await json<Page>("/issues?q=offline");

    expect(found.body.items.length).toBeGreaterThan(0);
  });

  it("counts by state type for the tabs", async () => {
    const { body } = await json<{ groups: { count: number }[] }>(
      "/issues/groups?project=PLAT&groupBy=stateType&limitPerGroup=0",
    );

    const total = body.groups.reduce((sum, group) => sum + group.count, 0);
    const listed = await json<Page>("/issues?project=PLAT&limit=200");

    expect(total).toBe(listed.body.items.length);
  });

  it("answers 404 for an issue in a project the persona can't read", async () => {
    setPersona("viewer");

    const response = await call("/issues/MOB-3");

    expect(response.status).toBe(404);
  });

  it("checks the version and the persona's rights on edit", async () => {
    const stale = await json<{ currentVersion: number }>("/issues/PLAT-31", {
      method: "PATCH",
      body: JSON.stringify({ version: 9, title: "New" }),
    });

    expect(stale).toMatchObject({ status: 409, body: { currentVersion: 1 } });

    const blank = await json<{ errors: Record<string, string[]> }>(
      "/issues/PLAT-31",
      { method: "PATCH", body: JSON.stringify({ version: 1, title: " " }) },
    );

    expect(blank.status).toBe(422);
    expect(blank.body.errors).toHaveProperty("title");

    const saved = await json<Row>("/issues/PLAT-31", {
      method: "PATCH",
      body: JSON.stringify({ version: 1, title: "Stream issue changes" }),
    });

    expect(saved).toMatchObject({ status: 200, body: { version: 2 } });

    setPersona("viewer");

    const refused = await call("/issues/PLAT-31", {
      method: "PATCH",
      body: JSON.stringify({ version: 2, title: "Other" }),
    });

    expect(refused.status).toBe(403);
  });

  it("creates an issue in the project's default state", async () => {
    const { status, body } = await json<Row>("/issues", {
      method: "POST",
      body: JSON.stringify({
        projectId: "00000000-0000-4000-8000-000000000201",
        title: "Show the stream's status",
        summary: "A small dot says whether pages refresh on their own.",
      }),
    });

    expect(status).toBe(201);
    expect(body).toMatchObject({
      identifier: "PLAT-42",
      state: { name: "Backlog" },
    });
  });

  it("lists relations both ways", async () => {
    const { body } = await json<{
      items: { identifier: string; kind: string }[];
    }>("/issues/PLAT-31/relations");

    expect(body.items).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ identifier: "PLAT-12", kind: "blockedBy" }),
        expect.objectContaining({ identifier: "PLAT-5", kind: "blocks" }),
      ]),
    );
  });

  it("follows and unfollows through the subscription", async () => {
    setPersona("contributor");

    await call("/issues/PLAT-31/subscription", {
      method: "PUT",
      body: JSON.stringify({ subscribed: true }),
    });

    const { body } = await json<{ items: { userId: string }[] }>(
      "/issues/PLAT-31/subscribers",
    );

    expect(body.items.map((person) => person.userId)).toContain(people.rui.id);
  });

  it("ticks a to-do with its version", async () => {
    const { body } = await json<{ todos: { id: string; version: number }[] }>(
      "/issues/PLAT-31",
    );

    const todo = at(body.todos, 1);

    const ticked = await json<{ done: boolean }>(
      `/issues/PLAT-31/todos/${todo.id}`,
      {
        method: "PATCH",
        body: JSON.stringify({ version: todo.version, done: true }),
      },
    );

    expect(ticked).toMatchObject({ status: 200, body: { done: true } });
  });

  it("lets only the author edit a comment", async () => {
    const { body } = await json<{ items: { id: string; version: number }[] }>(
      "/issues/PLAT-31/comments",
    );

    const rootByRui = at(body.items, 0);

    const asAdmin = await call(`/issues/PLAT-31/comments/${rootByRui.id}`, {
      method: "PUT",
      body: JSON.stringify({ body: "Edited", version: 1 }),
    });

    expect(asAdmin.status).toBe(403);

    setPersona("contributor");

    const asAuthor = await call(`/issues/PLAT-31/comments/${rootByRui.id}`, {
      method: "PUT",
      body: JSON.stringify({ body: "Edited", version: 1 }),
    });

    expect(asAuthor.status).toBe(200);
  });

  it("serves attachment bytes with their type", async () => {
    const { body } = await json<{
      items: { url: string; sizeBytes: number }[];
    }>("/issues/PLAT-31/attachments");

    const first = at(body.items, 0);
    const response = await call(first.url.replace("/api/v1", ""));

    expect(response.headers.get("Content-Type")).toBe("image/bmp");
    expect((await response.arrayBuffer()).byteLength).toBe(first.sizeBytes);
  });
});
