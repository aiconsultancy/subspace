/** A read loads the caller's access once and passes it on, however many parts of it need it. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Doc, documentsStack, type DocumentsStack, type Engine } from "./documents-stack";
import { testDatabase } from "./entra-stack";
import { accessMode, initiativeGrants, projectGrants, statementTracer } from "./statement-tracer";

type Issue = { id: string; identifier: string; parentId: string | null };
type Me = { accessStatus: string; directory?: { items: { name: string }[] } };

/** A read of the caller's initiatives alone, which scoped access already has in their grants. */
const memberInitiatives = 'from "initiative_memberships"';

function expectWaiting(me: Me) {
  expect(me.accessStatus).toBe("waitingForInitiative");
  expect(me.directory).toBeUndefined();
}

for (const engine of ["sqlite", "postgres"] satisfies Engine[]) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`access loads on ${engine}`, () => {
    const statements: string[] = [];
    /** Runs once, between a request's read of the caller's grants and its next statement. */
    let afterGrants: (() => void) | undefined;
    const tracer = statementTracer((sql) => {
      if (afterGrants && statements.at(-1)?.includes(projectGrants)) {
        const run = afterGrants;
        afterGrants = undefined;
        run();
      }
      statements.push(sql);
    });
    let api: DocumentsStack;
    let work: { id: string; name: string };
    let tracker: Issue;
    let child: Issue;
    let orphan: Issue;
    let page: Doc;
    let plan: { id: string; reference: string };

    beforeAll(async () => {
      api = await documentsStack(engine, tracer);
      work = await api.initiative("Work");
      const project = await api.project("NAV", work.id);
      const issue = (title: string, more: object = {}) =>
        api.post<Issue>(
          "/issues",
          { projectId: project.id, title, summary: "A summary.", ...more },
          api.admin,
          201,
        );
      tracker = await issue("Tracker", { type: "tracker" });
      child = await issue("Child", { parentId: tracker.id });
      page = await api.create({ kind: "project", ...project }, "Page");
      const text = { type: "spec", title: "Plan", content: "Text." };
      plan = await api.post(`/issues/${child.id}/documents`, text, api.admin, 201);
      // A project that the viewer cannot see, with the tracker of an issue that they can.
      const hidden = await api.project("HID", null);
      const secret = await issue("Secret", { projectId: hidden.id, type: "tracker" });
      orphan = await issue("Orphan", { parentId: secret.id });
      for (const [name, projectId] of [
        ["First", project.id],
        ["Second", undefined],
      ] as const) {
        const definition = { version: 2, tab: "all", projectId };
        await api.post(
          "/issue-views",
          { name, visibility: "personal", definition },
          api.viewer,
          201,
        );
      }
    }, 60_000);
    afterAll(() => api?.close());

    /** Answers the read, having loaded access once. An administrator has no grants to read. */
    async function loadsAccessOnce<T>(path: string, by = api.viewer, status = 200) {
      statements.length = 0;
      const answer = await api.call<T>(status, path, by);
      const grants = by === api.admin ? 0 : 1;
      for (const [part, loads] of [
        [accessMode, 1],
        [initiativeGrants, grants],
        [projectGrants, grants],
      ] as const)
        expect(
          statements.filter((sql) => sql.includes(part)),
          `${path}: ${part}`,
        ).toHaveLength(loads);
      return answer;
    }

    test("an issue list, its groups and a parent filter", async () => {
      const identifiers = ({ items }: { items: Issue[] }) => items.map((row) => row.identifier);
      const filters = `project=NAV&parent=${tracker.identifier}`;
      const list = await loadsAccessOnce<{ items: Issue[] }>(`/issues?${filters}`);
      expect(identifiers(list)).toEqual([child.identifier]);
      const { groups } = await loadsAccessOnce<{ groups: { count: number }[] }>(
        `/issues/groups?${filters}&groupBy=state`,
      );
      expect(groups.reduce((total, { count }) => total + count, 0)).toBe(1);
      const parents = await loadsAccessOnce<{ items: Issue[] }>(
        `/issues?parentFor=${child.identifier}`,
      );
      expect(identifiers(parents)).toContain(tracker.identifier);
    });

    test("an issue's row without the parent that the reader cannot see", async () => {
      type Groups = { groups: { items: Issue[] }[] };
      const parent = (rows: Issue[]) => rows.find(({ id }) => id === orphan.id)?.parentId;
      const list = await loadsAccessOnce<{ items: Issue[] }>("/issues");
      const { groups } = await loadsAccessOnce<Groups>("/issues/groups?project=NAV&groupBy=state");
      const grouped = groups.flatMap(({ items }) => items);
      expect([parent(list.items), parent(grouped)]).toEqual([null, null]);
    });

    test("saved views, whatever their number", async () => {
      const { items } = await loadsAccessOnce<{ items: { issueCount: { value: number } }[] }>(
        "/issue-views",
      );
      expect(items.map(({ issueCount }) => issueCount.value)).toEqual([2, 2]);
    });

    test("the identity with its directory", async () => {
      const path = "/me?includeDirectory=true";
      for (const by of [api.admin, api.viewer]) {
        const me = await loadsAccessOnce<Me>(path, by);
        expect(me.directory?.items.map(({ name }) => name)).toEqual(["Work"]);
        expect(statements.filter((sql) => sql.includes(memberInitiatives))).toEqual([]);
      }
      expectWaiting(await loadsAccessOnce<Me>(path, api.waiting));
    });

    test("the identity without a directory too long for the shell, whose details stay unread", async () => {
      const filler = Array.from(
        { length: 200 },
        () => `('${crypto.randomUUID()}', '${api.organisationId}', 'Filler', '${api.admin.id}')`,
      );
      await api.run(
        `insert into initiatives (id, organisation_id, name, owner_id) values ${filler}`,
      );
      try {
        const me = await loadsAccessOnce<Me>("/me?includeDirectory=true");
        expect(me.accessStatus).toBe("available");
        expect(me.directory).toBeUndefined();
        // Only the caller's grants.
        expect(statements.filter((sql) => sql.includes('from "initiatives"'))).toHaveLength(1);
      } finally {
        await api.run("delete from initiatives where name = 'Filler'");
      }
    });

    test("a document by its ID or key, of either kind", async () => {
      expect(await loadsAccessOnce<Doc>(`/documents/${page.id}`)).toMatchObject({ title: "Page" });
      for (const reference of [plan.id, plan.reference]) {
        const found = await loadsAccessOnce<Doc>(`/documents/${reference}`);
        expect(found).toMatchObject({ id: plan.id, title: "Plan" });
      }
      for (const { id } of [page, plan])
        await loadsAccessOnce(`/documents/${id}`, api.waiting, 404);
      await loadsAccessOnce(`/issues/${child.id}/documents`);
    });

    // Last, because it changes the names that the tests above expect.
    test("access removed during a read changes the next answer and no part of this one", async () => {
      const { version } = await api.call<{ version: number }>(200, "/projects/NAV");
      await api.put("/projects/NAV/cycle-settings", {
        version,
        enabled: true,
        lengthWeeks: 1,
        startDay: "monday",
        cyclesAhead: 1,
        carryOver: true,
      });
      const cycles = await api.call<{ items: { id: string; projectId: string }[] }>(
        200,
        "/issue-cycles?project=NAV",
      );
      const cycle = cycles.items[0]!;
      await api.post(`/issue-cycles/${cycle.id}/issues`, { issues: [child.id] });
      await api.run(`insert into issue_cycle_results (organisation_id, project_id, cycle_id,
          issue_id, state_type, state_name, outcome)
        values ('${api.organisationId}', '${cycle.projectId}', '${cycle.id}',
          '${child.id}', 'completed', 'Done', 'completed')`);
      for (const part of ["", "/trackers", "/results"])
        await loadsAccessOnce(`/issue-cycles/${cycle.id}${part}`);

      /** Removes the viewer's access during one read, and answers the next. */
      async function readAfterRemoval<T>(path: string, status: number) {
        const before = await api.call(200, path, api.viewer);
        let failure: unknown;
        afterGrants = () => {
          try {
            // New names would show in an answer that kept the old access but read its data later.
            api.runNow(`delete from initiative_memberships where user_id = '${api.viewer.id}';
              update initiatives set name = name || '.';
              update issues set title = title || '.';
              update project_document_revisions set title = title || '.'`);
          } catch (error) {
            failure = error;
          }
        };
        const during = await api.call(200, path, api.viewer).finally(() => {
          // Thrown here, as the API would hide it and a long wait fails the read as well.
          if (failure) throw failure;
        });
        expect(afterGrants, path).toBeUndefined();
        expect(during, path).toEqual(before);
        const next = await api.call<T>(status, path, api.viewer);
        await api.grant("initiatives", work.id, api.viewer, "viewer");
        return next;
      }
      for (const path of [
        "/issues?project=NAV",
        `/documents/${page.id}`,
        `/documents/${plan.id}`,
        `/issue-cycles/${cycle.id}/trackers`,
        `/issue-cycles/${cycle.id}/results`,
      ])
        await readAfterRemoval(path, 404);
      expectWaiting(await readAfterRemoval<Me>("/me?includeDirectory=true", 200));
    }, 30_000);
  });
}
