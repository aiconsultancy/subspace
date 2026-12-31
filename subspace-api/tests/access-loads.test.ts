/** A read loads the caller's access once and passes it on, however many parts of it need it. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Doc, documentsStack, type DocumentsStack, type Engine } from "./documents-stack";
import { testDatabase } from "./entra-stack";
import { statementTracer } from "./statement-tracer";

type Issue = { id: string; identifier: string };

/** What each part of one load of a caller's access reads: the mode, then their grants. */
const accessMode = '"initiative_access_mode"';
const initiativeGrants = 'from "initiatives" left join "initiative_memberships"';
const projectGrants = 'from "project_memberships"';

for (const engine of ["sqlite", "postgres"] satisfies Engine[]) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`access loads on ${engine}`, () => {
    const statements: string[] = [];
    const tracer = statementTracer((sql) => statements.push(sql));
    let api: DocumentsStack;
    let work: { id: string; name: string };
    let tracker: Issue;
    let child: Issue;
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
      for (const name of ["First", "Second"]) {
        const definition = { version: 2, tab: "all", projectId: project.id };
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

    test("saved views, whatever their number", async () => {
      const { items } = await loadsAccessOnce<{ items: { issueCount: { value: number } }[] }>(
        "/issue-views",
      );
      expect(items.map(({ issueCount }) => issueCount.value)).toEqual([2, 2]);
    });

    test("the identity with its directory", async () => {
      const path = "/me?includeDirectory=true";
      type Me = { accessStatus: string; directory?: { items: { name: string }[] } };
      for (const by of [api.admin, api.viewer]) {
        const me = await loadsAccessOnce<Me>(path, by);
        expect(me.directory?.items.map(({ name }) => name)).toEqual(["Work"]);
      }
      const waiting = await loadsAccessOnce<Me>(path, api.waiting);
      expect(waiting.accessStatus).toBe("waitingForInitiative");
      expect(waiting.directory).toBeUndefined();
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
  });
}
