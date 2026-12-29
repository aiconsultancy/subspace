import { describe, expect, it } from "vitest";

import { call, request } from "@/test/mock-requests.ts";

import { relateToWholeProject, storedIssue } from "@/test/issues.ts";

import { issueLabels, workflows } from "@/mocks/fixtures/issues.ts";
import { milestoneNamed } from "@/mocks/fixtures/milestones.ts";
import { setPersona } from "@/mocks/state.ts";

import type {
  IssueDetail,
  IssuePullRequest,
} from "@/integrations/issues/types.ts";
import type { Page as ApiPage } from "@/lib/api/pages.ts";

interface Row {
  readonly identifier: string;
  readonly version: number;
  readonly parentId: string | null;
  readonly state: { readonly name: string };
}

interface Page {
  readonly items: readonly Row[];
  readonly nextCursor: string | null;
}

interface Group extends Page {
  readonly stateId: string;
  readonly stateType: string;
  readonly count: number;
}

/** The API gives a finished state's count without its issues. */
function firstRows({ stateType }: Group, limit: number) {
  return ["completed", "canceled", "duplicate"].includes(stateType) ? 0 : limit;
}

const keys = (page: Page) => page.items.map((item) => item.identifier);

function at<T>(items: readonly T[], index: number): T {
  const item = items[index];

  if (item === undefined) throw new Error(`Nothing at ${String(index)}`);

  return item;
}

/** A workflow state's id by its name. */
function stateId(name: string, project = "PLAT") {
  const state = workflows[project]?.find((item) => item.name === name);

  if (state === undefined) throw new Error(`No state ${name}`);

  return state.id;
}

describe("the issue mock", () => {
  it("applies project IDs before paging and grouping", async () => {
    const mobile = "00000000-0000-4000-8000-000000000202";
    const page = await call<Page>(`/issues?projectIds=${mobile}&limit=1`);
    expect(keys(page.body)).toHaveLength(1);
    expect(keys(page.body)[0]).toMatch(/^MOB-/u);
    expect(page.body.nextCursor).not.toBeNull();

    const counts = await call<{ groups: Group[] }>(
      `/issues/groups?projectIds=${mobile}&groupBy=stateType&limitPerGroup=0`,
    );

    expect(
      counts.body.groups.reduce((sum, group) => sum + group.count, 0),
    ).toBe(10);
    expect((await call("/issues?projectIds=invalid")).status).toBe(400);
  });

  it("keeps issues to the persona's projects", async () => {
    setPersona("viewer");

    const { body } = await call<Page>("/issues?limit=200");

    expect(keys(body).some((key) => key.startsWith("MOB-"))).toBe(false);
    expect(keys(body)).toContain("PLAT-31");
  });

  it("filters by assignee, state type and search", async () => {
    setPersona("contributor");

    const mine = await call<Page>("/issues?assignee=me&project=PLAT");

    expect(keys(mine.body).toSorted()).toStrictEqual([
      "PLAT-12",
      "PLAT-40",
      "PLAT-9",
    ]);

    const backlog = await call<Page>(
      "/issues?project=PLAT&stateType=backlog&order=manual",
    );

    expect(keys(backlog.body)).toStrictEqual([
      "PLAT-6",
      "PLAT-20",
      "PLAT-21",
      "PLAT-22",
    ]);

    const found = await call<Page>("/issues?q=offline");

    expect(found.body.items.length).toBeGreaterThan(0);
  });

  it("filters by owner: a person, me or nobody", async () => {
    setPersona("contributor");

    const rui = await call<Page>("/issues?owner=me&project=PLAT&limit=200");
    const none = await call<Page>("/issues?owner=none&project=PLAT");

    expect(keys(rui.body)).toContain("PLAT-4");
    expect(keys(rui.body)).not.toContain("PLAT-1");
    expect(keys(none.body)).toStrictEqual(["PLAT-14"]);
  });

  it("reads the parent filter as the API does: an issue, none, or missing", async () => {
    const top = await call<Page>("/issues?project=PLAT&parent=none&limit=200");
    const all = await call<Page>("/issues?project=PLAT&limit=200");

    expect(keys(top.body)).toContain("PLAT-1");
    expect(top.body.items).toStrictEqual(
      all.body.items.filter(({ parentId }) => parentId === null),
    );

    const grouped = await call<{ groups: { count: number }[] }>(
      "/issues/groups?project=PLAT&parent=none&groupBy=stateType&limitPerGroup=0",
    );

    expect(
      grouped.body.groups.reduce((sum, group) => sum + group.count, 0),
    ).toBe(top.body.items.length);

    const children = await call<Page>("/issues?parent=PLAT-1&limit=200");

    expect(keys(children.body)).toContain("PLAT-31");
    expect(keys(children.body)).not.toContain("PLAT-1");

    setPersona("viewer");

    for (const parent of ["PLAT-999", "MOB-1"])
      for (const path of ["/issues?", "/issues/groups?groupBy=stateType&"])
        expect((await request(`${path}parent=${parent}`)).status).toBe(404);
  });

  it("counts by state type for the tabs, empty types included", async () => {
    const { body } = await call<{ groups: Group[] }>(
      "/issues/groups?project=PLAT&groupBy=stateType&limitPerGroup=0",
    );

    expect(body.groups.map(({ stateType }) => stateType)).toStrictEqual([
      "triage",
      "backlog",
      "unstarted",
      "started",
      "completed",
      "canceled",
      "duplicate",
    ]);

    const total = body.groups.reduce((sum, group) => sum + group.count, 0);
    const listed = await call<Page>("/issues?project=PLAT&limit=200");

    expect(total).toBe(listed.body.items.length);
  });

  it("lists the issues of a milestone, and those without one", async () => {
    const milestone = milestoneNamed("WEB", "M1 Follow usage");
    const inMilestone = await call<Page>(`/issues?milestone=${milestone?.id}`);
    const without = await call<Page>("/issues?project=WEB&milestone=none");

    expect(keys(inMilestone.body)).toStrictEqual([
      "WEB-11",
      "WEB-5",
      "WEB-13",
      "WEB-10",
    ]);
    expect(keys(without.body)).not.toHaveLength(0);
    expect(keys(without.body)).not.toContain("WEB-11");
  });

  it("reads a project's workflow by its key or its ID", async () => {
    const [byKey, byId] = await Promise.all(
      ["PLAT", workflows["PLAT"]?.[0]?.projectId].map((project) =>
        call(`/projects/${project}/workflow-states`),
      ),
    );

    expect(byKey?.status).toBe(200);
    expect(byId).toStrictEqual(byKey);
  });

  it("groups a project by its states, whose issues the list then gives", async () => {
    const { body } = await call<{ groups: Group[] }>(
      "/issues/groups?project=PLAT&groupBy=state&limitPerGroup=2",
    );

    // Every state in the workflow's order, with those that hold no issue.
    expect(
      body.groups.map(({ stateId, stateType }) => [stateId, stateType]),
    ).toStrictEqual(workflows["PLAT"]?.map(({ id, type }) => [id, type]));

    for (const group of body.groups) {
      const listed = await call<Page>(
        `/issues?project=PLAT&stateId=${group.stateId}&limit=200`,
      );

      expect(listed.body.items).toHaveLength(group.count);
      expect(group.items).toStrictEqual(
        listed.body.items.slice(0, firstRows(group, 2)),
      );
    }
  });

  it("continues a state's issues from its group's cursor", async () => {
    const { body } = await call<{ groups: Group[] }>(
      "/issues/groups?project=PLAT&groupBy=state&limitPerGroup=1",
    );

    const continued = body.groups.filter(({ nextCursor }) => nextCursor);

    expect(continued).not.toHaveLength(0);

    for (const { stateId, count, items, nextCursor } of continued) {
      const rest = await call<Page>(
        `/issues?project=PLAT&stateId=${stateId}&cursor=${nextCursor}`,
      );

      expect(
        new Set([...keys({ items, nextCursor }), ...keys(rest.body)]).size,
      ).toBe(count);
    }
  });

  it("takes a project's ID in place of its key", async () => {
    const projectId = workflows["PLAT"]?.[0]?.projectId;

    for (const path of ["/issues?", "/issues/groups?groupBy=state&"])
      await expect(call(`${path}project=${projectId}`)).resolves.toStrictEqual(
        await call(`${path}project=PLAT`),
      );
  });

  it("gives 25 issues of a group unless the request says how many", async () => {
    const projectId = workflows["WEB"]?.[0]?.projectId;

    await Promise.all(
      Array.from({ length: 26 }, async (_, index) =>
        call("/issues", {
          method: "POST",
          body: {
            projectId,
            title: `Issue ${String(index)}`,
            summary: "Sample.",
          },
        }),
      ),
    );

    const groups = "/issues/groups?project=WEB&groupBy=state";
    const { body } = await call<{ groups: Group[] }>(groups);

    expect(Math.max(...body.groups.map(({ items }) => items.length))).toBe(25);
    await expect(call(`${groups}&limitPerGroup=25`)).resolves.toMatchObject({
      body,
    });
  });

  it.each([
    "/issues/groups?groupBy=state",
    "/issues/groups?project=PLAT",
    "/issues/groups?project=PLAT&groupBy=owner",
    "/issues/groups?project=PLAT&groupBy=state&limitPerGroup=26",
    "/issues?project=PLAT&stateId=Todo",
  ])("refuses %s, as the API does", async (path) => {
    expect((await call(path)).status).toBe(400);
  });

  it("answers 404 for an issue in a project the persona can't read", async () => {
    setPersona("viewer");

    const response = await request("/issues/MOB-3");

    expect(response.status).toBe(404);
  });

  it("checks the version and the persona's rights on edit", async () => {
    const stale = await call<{ currentVersion: number }>("/issues/PLAT-31", {
      method: "PATCH",
      body: { version: 9, title: "New" },
    });

    expect(stale).toMatchObject({ status: 409, body: { currentVersion: 1 } });

    const blank = await call<{ errors: Record<string, string[]> }>(
      "/issues/PLAT-31",
      { method: "PATCH", body: { version: 1, title: " " } },
    );

    expect(blank.status).toBe(422);
    expect(blank.body.errors).toHaveProperty("title");

    const saved = await call<Row>("/issues/PLAT-31", {
      method: "PATCH",
      body: { version: 1, title: "Stream issue changes" },
    });

    expect(saved).toMatchObject({ status: 200, body: { version: 2 } });

    setPersona("viewer");

    const refused = await request("/issues/PLAT-31", {
      method: "PATCH",
      body: { version: 2, title: "Other" },
    });

    expect(refused.status).toBe(403);
  });

  it("moves an issue between states as the API does", async () => {
    const moved = await call<Row & { lastActivity: unknown }>(
      "/issues/PLAT-31",
      { method: "PATCH", body: { version: 1, stateId: stateId("In review") } },
    );

    expect(moved).toMatchObject({
      status: 200,
      body: {
        version: 2,
        state: { name: "In review" },
        lastActivity: {
          kind: "issue.changed",
          actor: { type: "human", person: { displayName: "Ada Kim" } },
        },
      },
    });

    const stale = await call<{ detail: string; currentVersion: number }>(
      "/issues/PLAT-31",
      { method: "PATCH", body: { version: 1, stateId: stateId("Done") } },
    );

    expect(stale).toMatchObject({
      status: 409,
      body: { detail: "The issue version is stale.", currentVersion: 2 },
    });

    const duplicate = await call<{ detail: string }>("/issues/PLAT-31", {
      method: "PATCH",
      body: { version: 2, stateId: stateId("Duplicate") },
    });

    expect(duplicate).toMatchObject({
      status: 400,
      body: { detail: "Select a writable state from this project." },
    });

    const elsewhere = await call<{ detail: string }>("/issues/PLAT-31", {
      method: "PATCH",
      body: { version: 2, stateId: stateId("Todo", "MOB") },
    });

    expect(elsewhere.status).toBe(400);

    const tracker = await call<{ detail: string }>("/issues/PLAT-1", {
      method: "PATCH",
      body: { version: 1, stateId: stateId("Done") },
    });

    expect(tracker).toMatchObject({
      status: 400,
      body: {
        detail: "Tracker state is derived. Confirm moving its open children.",
      },
    });
  });

  it("summarises the linked pull requests returned across pages", async () => {
    const path = "/issues/PLAT-4/pull-requests";
    const first = await call<ApiPage<IssuePullRequest>>(`${path}?limit=1`);

    expect(first).toMatchObject({
      status: 200,
      body: {
        items: [{ number: 46, state: "open" }],
        nextCursor: expect.any(String),
      },
    });

    const cursor = encodeURIComponent(String(first.body.nextCursor));

    await expect(
      call<ApiPage<IssuePullRequest>>(`${path}?limit=2&cursor=${cursor}`),
    ).resolves.toMatchObject({
      status: 200,
      body: {
        items: [
          { number: 45, state: "merged" },
          { number: 44, state: "closed" },
        ],
        nextCursor: null,
      },
    });

    const { body } =
      await call<Pick<IssueDetail, "pullRequestSummary">>("/issues/PLAT-4");

    expect(body.pullRequestSummary).toMatchObject({
      total: 3,
      open: 1,
      merged: 1,
      closed: 1,
      closingPending: 1,
    });
  });

  it("checks pull request scope and page limits and returns an empty page for unlinked issues", async () => {
    const path = "/issues/PLAT-4/pull-requests";

    expect((await request(path, { token: null })).status).toBe(401);
    expect((await request(`${path}?limit=0`)).status).toBe(400);
    await expect(call("/issues/PLAT-1/pull-requests")).resolves.toMatchObject({
      status: 200,
      body: { items: [], nextCursor: null },
    });

    setPersona("viewer");

    expect((await request("/issues/MOB-2/pull-requests")).status).toBe(404);
  });

  it("keeps an estimate off a tracker, as the API does", async () => {
    const kept = await call<{ detail: string }>("/issues/PLAT-9", {
      method: "PATCH",
      body: { version: 1, type: "tracker", parentId: null },
    });

    expect(kept).toMatchObject({
      status: 400,
      body: { detail: "Trackers cannot have an estimate." },
    });

    const dropped = await call<Row>("/issues/PLAT-9", {
      method: "PATCH",
      body: { version: 1, type: "tracker", parentId: null, estimate: null },
    });

    expect(dropped.status).toBe(200);
  });

  it("refuses an archived label in a new label list", async () => {
    const refused = await call<{ detail: string; errors?: unknown }>(
      "/issues/PLAT-31",
      {
        method: "PATCH",
        body: { version: 1, labelIds: [issueLabels.legacy.id] },
      },
    );

    expect(refused).toMatchObject({
      status: 400,
      body: { detail: "Labels must be active and belong to the organisation." },
    });
  });

  it("creates an issue in the project's default state", async () => {
    const { status, body } = await call<Row>("/issues", {
      method: "POST",
      body: {
        projectId: "00000000-0000-4000-8000-000000000201",
        title: "Show the stream's status",
        summary: "A small dot says whether pages refresh on their own.",
      },
    });

    expect(status).toBe(201);
    expect(body).toMatchObject({
      identifier: "PLAT-42",
      state: { name: "Backlog" },
    });
  });

  it("lists relations both ways", async () => {
    const { body } = await call<{
      items: { identifier: string; kind: string }[];
    }>("/issues/PLAT-31/relations");

    expect(body.items).toStrictEqual(
      expect.arrayContaining([
        expect.objectContaining({ identifier: "PLAT-12", kind: "blockedBy" }),
        expect.objectContaining({ identifier: "PLAT-5", kind: "blocks" }),
      ]),
    );
  });

  it("gives the detail's first 20 relations in the API's order, continued by the relations", async () => {
    relateToWholeProject("PLAT-31");

    const detail = await call<{
      relations: Page & { items: { kind: string }[] };
    }>("/issues/PLAT-31");

    const { relations } = detail.body;

    expect(relations.items).toHaveLength(20);
    // By kind, then key bytewise with a colon after it: PLAT-10 before PLAT-1.
    expect(relations.items.slice(0, 3)).toStrictEqual([
      expect.objectContaining({ identifier: "PLAT-12", kind: "blockedBy" }),
      expect.objectContaining({ identifier: "PLAT-5", kind: "blocks" }),
      expect.objectContaining({ identifier: "PLAT-10", kind: "relatedTo" }),
    ]);
    expect(relations.nextCursor).not.toBeNull();

    const rest = await call<Page>(
      `/issues/PLAT-31/relations?cursor=${String(relations.nextCursor)}`,
    );

    expect(keys(rest.body)).toStrictEqual(["PLAT-7", "PLAT-8", "PLAT-9"]);
    expect(rest.body.nextCursor).toBeNull();
  });

  it("gives the detail no cursor when every relation fits", async () => {
    const { body } = await call<{ relations: Page }>("/issues/PLAT-31");

    expect(keys(body.relations)).toStrictEqual([
      "PLAT-12",
      "PLAT-5",
      "PLAT-20",
    ]);
    expect(body.relations.nextCursor).toBeNull();
  });

  it("follows and unfollows through the subscription, shown in the detail", async () => {
    setPersona("contributor");

    await request("/issues/PLAT-31/subscription", {
      method: "PUT",
      body: { subscribed: false },
    });

    const unfollowed = await call<{ subscription: unknown }>("/issues/PLAT-31");

    await request("/issues/PLAT-31/subscription", {
      method: "PUT",
      body: { subscribed: true },
    });

    const followed = await call<{ subscription: unknown }>("/issues/PLAT-31");

    expect(unfollowed.body.subscription).toStrictEqual({
      subscribed: false,
      explicitChoice: true,
    });
    expect(followed.body.subscription).toStrictEqual({
      subscribed: true,
      explicitChoice: true,
    });
  });

  it("keeps an explicit unfollow when the person comments", async () => {
    await request("/issues/PLAT-31/subscription", {
      method: "PUT",
      body: { subscribed: false },
    });
    await request("/issues/PLAT-31/comments", {
      method: "POST",
      body: { body: "Still looking.", parentCommentId: null },
    });

    const { body } = await call<{ subscription: unknown }>("/issues/PLAT-31");

    expect(body.subscription).toStrictEqual({
      subscribed: false,
      explicitChoice: true,
    });
  });

  it("follows automatically without an explicit choice", async () => {
    const { body } = await call<{ subscription: unknown }>("/issues/PLAT-31");

    expect(body.subscription).toStrictEqual({
      subscribed: true,
      explicitChoice: false,
    });
  });

  it("ticks a to-do with its version", async () => {
    const { body } = await call<{ todos: { id: string; version: number }[] }>(
      "/issues/PLAT-31",
    );

    const todo = at(body.todos, 1);

    const ticked = await call<{ done: boolean }>(
      `/issues/PLAT-31/todos/${todo.id}`,
      {
        method: "PATCH",
        body: { version: todo.version, done: true },
      },
    );

    expect(ticked).toMatchObject({ status: 200, body: { done: true } });
  });

  it("lets only the author edit a comment", async () => {
    const { body } = await call<{ items: { id: string; version: number }[] }>(
      "/issues/PLAT-31/comments",
    );

    const rootByRui = at(body.items, 0);
    expect(rootByRui).toMatchObject({ kind: "comment", needsAttention: false });

    const asAdmin = await request(`/issues/PLAT-31/comments/${rootByRui.id}`, {
      method: "PUT",
      body: { body: "Edited", version: 1 },
    });

    expect(asAdmin.status).toBe(403);

    setPersona("contributor");

    const asAuthor = await request(`/issues/PLAT-31/comments/${rootByRui.id}`, {
      method: "PUT",
      body: { body: "Edited", version: 1 },
    });

    expect(asAuthor.status).toBe(200);
  });

  it("serves attachment bytes with their type", async () => {
    const { body } = await call<{
      items: { url: string; sizeBytes: number }[];
    }>("/issues/PLAT-31/attachments");

    const first = at(body.items, 0);
    const response = await request(first.url.replace("/api/v1", ""));

    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect((await response.arrayBuffer()).byteLength).toBe(first.sizeBytes);
  });
});

describe("issue positions", () => {
  it("excludes unreadable children from both tracker progress and the ordered list", async () => {
    const hidden = storedIssue("MOB-2");

    hidden.parentId = storedIssue("PLAT-20").id;
    const complete = await call<IssueDetail>("/issues/PLAT-20");

    expect(complete.body.progress?.sample.map((child) => child.id)).toContain(
      hidden.id,
    );
    setPersona("viewer");
    const scoped = await call<IssueDetail>("/issues/PLAT-20");

    expect(scoped.body.progress?.total).toBe(2);
    expect(scoped.body.progress?.sample.map((child) => child.id)).not.toContain(
      hidden.id,
    );
    expect(scoped.body.children?.items.map((child) => child.id)).not.toContain(
      hidden.id,
    );
  });

  it("keeps project and sibling positions independent through paging and rejects stale versions", async () => {
    const path = "/issues/PLAT-22";
    const sibling = { before: "PLAT-21" };

    const edit = {
      method: "PATCH",
      body: { version: 1, subIssuePosition: sibling },
    };

    await call(path, edit);
    await expect(call(path, edit)).resolves.toMatchObject({
      status: 409,
      body: { currentVersion: 2 },
    });

    const list = "/issues?parent=PLAT-20&order=manual&limit=1";
    const first = await call<Page>(list);

    expect(keys(first.body)).toStrictEqual(["PLAT-22"]);
    expect(
      keys(
        (await call<Page>(list + "&cursor=" + String(first.body.nextCursor)))
          .body,
      ),
    ).toStrictEqual(["PLAT-21"]);
    const parent = await call<IssueDetail>("/issues/PLAT-20");

    expect(
      parent.body.children?.items.map((child) => child.identifier),
    ).toStrictEqual(["PLAT-22", "PLAT-21"]);

    const project = await call<Page>(
      "/issues?project=PLAT&stateType=backlog&order=manual",
    );

    expect(keys(project.body)).toStrictEqual([
      "PLAT-6",
      "PLAT-20",
      "PLAT-21",
      "PLAT-22",
    ]);
  });

  it.each([
    { subIssuePosition: { before: "PLAT-31" } },
    { projectPosition: { after: "MOB-1" } },
    { projectPosition: { before: "PLAT-21" } },
    { projectPosition: { at: "first", after: "PLAT-20" } },
    {
      projectPosition: { at: "first" },
      subIssuePosition: { after: "PLAT-31" },
    },
  ])(
    "rejects an invalid position without applying any part of the edit",
    async (change) => {
      const response = await call("/issues/PLAT-21", {
        method: "PATCH",
        body: { version: 1, ...change },
      });

      expect(response.status).toBe(400);
      expect(storedIssue("PLAT-21")).toMatchObject({
        projectRank: 21,
        subIssueRank: 21,
        version: 1,
      });
    },
  );

  it("requires access to edit the parent as well as the child", async () => {
    const child = storedIssue("MOB-2");
    const parent = storedIssue("PLAT-1");

    child.parentId = parent.id;
    setPersona("owner");

    const result = await call("/issues/MOB-2", {
      method: "PATCH",
      body: { version: 1, subIssuePosition: { at: "first" } },
    });

    expect(result.status).toBe(403);
    expect(child.version).toBe(1);
  });

  it("breaks priority ties by due date, then oldest creation, with undated work last", async () => {
    const first = storedIssue("PLAT-6");
    const last = storedIssue("PLAT-22");

    first.priority = 3;
    first.dueDate = "2026-12-03";
    last.priority = 3;
    last.dueDate = "2026-12-01";

    const project = await call<Page>(
      "/issues?project=PLAT&stateType=backlog&order=priority",
    );

    expect(keys(project.body)).toStrictEqual([
      "PLAT-22",
      "PLAT-6",
      "PLAT-20",
      "PLAT-21",
    ]);
  });
});
