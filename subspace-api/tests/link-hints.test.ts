/** A write to one issue that changes a link tells the issue at its other end, once, and leaves that issue as it was. */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { updateEvents } from "./decision-collaboration-fixture";
import { type Caller, documentsStack, type DocumentsStack, type Engine } from "./documents-stack";
import { testDatabase } from "./entra-stack";
import { statementTracer } from "./statement-tracer";

type Issue = { id: string; identifier: string; version: number; updatedAt: string };
type Hint = { identifier: string; parentIdentifier: string | null; version: number };

for (const engine of ["sqlite", "postgres"] satisfies Engine[]) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`changed links on ${engine}`, () => {
    const statements: string[] = [];
    let api: DocumentsStack;
    const projects: Record<string, string> = {};
    /** In NAV, which is where the other ends are. */
    let one: Issue;
    let two: Issue;

    beforeAll(async () => {
      api = await documentsStack(
        engine,
        statementTracer((sql) => statements.push(sql)),
      );
      const work = await api.initiative("Work");
      const more = await api.initiative("More");
      for (const [key, { id }] of [
        ["NAV", work],
        ["OTH", more],
        ["FAR", more],
      ] as const)
        projects[key] = (await api.project(key, id)).id;
      // This person reads NAV alone.
      await api.grant("initiatives", work.id, api.waiting, "viewer");
    }, 60_000);
    afterAll(() => api?.close());

    const create = (key: string, fields: object = {}) =>
      api.post<Issue>(
        "/issues",
        { projectId: projects[key], title: "An example", summary: "A summary.", ...fields },
        api.admin,
        201,
      );
    const read = (issue: Issue) => api.call<Issue>(200, `/issues/${issue.id}`);
    const edit = async (issue: Issue, fields: object) =>
      api.call<Issue>(200, `/issues/${issue.id}`, api.admin, "PATCH", {
        version: (await read(issue)).version,
        ...fields,
      });
    beforeEach(async () => {
      one = await create("NAV");
      two = await create("NAV");
    });

    /** What the project's stream says of issues while `write` runs, in any order. */
    async function heard(key: string, write: () => Promise<unknown>, by: Caller = api.admin) {
      const stream = updateEvents(await api.updates(key, by));
      expect(await stream.next()).toMatchObject({ event: "ready" });
      await write();
      // Events come in the order of their commits, so this one ends what the write sent.
      const last = await create(key);
      const hints: Hint[] = [];
      for (;;) {
        const { event, data } = await stream.next();
        if (event !== "issueChanged") continue;
        if ((data as Hint).identifier === last.identifier) break;
        hints.push(data as Hint);
      }
      await stream.close();
      return hints;
    }
    const named = (hints: readonly Hint[]) => hints.map(({ identifier }) => identifier).sort();
    const names = (...issues: Issue[]) => issues.map(({ identifier }) => identifier).sort();

    test("a decision tells the issue that it is unlinked from", async () => {
      const { id } = await api.post<{ id: string }>(
        "/decisions",
        {
          projectId: projects.NAV,
          title: "Choose an example",
          decidedOn: "2026-01-02",
          decision: "Use the first example.",
          issueIds: [one.id, two.id],
        },
        api.admin,
        201,
      );
      const keep = () => api.put(`/decisions/${id}`, { version: 1, issueIds: [two.id] });
      expect(named(await heard("NAV", keep))).toEqual(names(one, two));
      const { version, updatedAt } = one;
      expect(await read(one)).toMatchObject({ version, updatedAt });
    });

    test("a relation tells the issue at its other end when it comes, changes and goes", async () => {
      const made: Issue[] = [];
      const relate = async () =>
        made.push(await create("OTH", { relations: { blocks: [one.id], relatedTo: [two.id] } }));
      expect(named(await heard("NAV", relate))).toEqual(names(one, two));

      const [issue] = made as [Issue];
      const change = (relations: object) => () => edit(issue, { relations });
      const swap = change({ remove: { blocks: [one.id] }, add: { blockedBy: [one.id, two.id] } });
      expect(named(await heard("NAV", swap))).toEqual(names(one, two));
      const again = change({ remove: { blocks: [one.id] }, add: { blockedBy: [one.id] } });
      expect(named(await heard("NAV", again))).toEqual([]);
      const duplicate = change({ duplicateOf: one.id });
      expect(named(await heard("NAV", duplicate))).toEqual(names(one));
      const other = change({ duplicateOf: two.id });
      expect(named(await heard("NAV", other))).toEqual(names(one, two));
      const none = change({ duplicateOf: null });
      expect(named(await heard("NAV", none))).toEqual(names(two));
    });

    test("a parent in another project hears of each sub-issue that comes or goes", async () => {
      const made: Issue[] = [];
      const add = async () => made.push(await create("OTH", { parentId: one.id }));
      expect(named(await heard("NAV", add))).toEqual(names(one));
      const [child] = made as [Issue];
      const swap = () => edit(child, { parentId: two.id });
      expect(named(await heard("NAV", swap))).toEqual(names(one, two));
      // Its title is no link.
      const rename = () => edit(child, { title: "Another title" });
      expect(named(await heard("NAV", rename))).toEqual([]);

      const move = async () => {
        const { version } = await read(child);
        const destination = { destinationProjectId: projects.FAR, version };
        const { token } = await api.post<{ token: string }>(
          `/issues/${child.id}/move-preview`,
          destination,
        );
        await api.post(`/issues/${child.id}/move`, { ...destination, token });
      };
      expect(named(await heard("NAV", move))).toEqual(names(two));
    });

    test("a tracker hears once, whether its state follows the sub-issue or not", async () => {
      const tracker = await create("NAV", { type: "tracker" });
      const [state] = (
        await api.call<{ items: { id: string; type: string }[] }>(
          200,
          `/projects/${projects.OTH}/workflow-states`,
        )
      ).items.filter(({ type }) => type === "started");
      const started = { parentId: tracker.id, stateId: state!.id };
      const first = await heard("NAV", () => create("OTH", started));
      expect(first).toMatchObject([{ identifier: tracker.identifier, version: 2 }]);
      const second = await heard("NAV", () => create("OTH", started));
      expect(second).toMatchObject([{ identifier: tracker.identifier, version: 2 }]);
    });

    test("who may not read a project hears nothing of its end of the link", async () => {
      const far = await create("OTH");
      await edit(one, { parentId: far.id });
      const relate = (kind: string) => () =>
        edit(far, { relations: { add: { [kind]: [one.id, two.id] } } });
      expect(await heard("NAV", relate("blocks"))).toContainEqual(
        expect.objectContaining({
          identifier: one.identifier,
          parentIdentifier: far.identifier,
        }),
      );
      const hints = await heard("NAV", relate("relatedTo"), api.waiting);
      expect(named(hints)).toEqual(names(one, two));
      expect(JSON.stringify(hints)).not.toContain("OTH");
      expect((await api.updates("OTH", api.waiting)).status).toBe(404);
    });

    test("the issue at the other end keeps its version, dates, history and its followers' inboxes", async () => {
      await api.put(`/issues/${one.id}/subscription`, { subscribed: true }, api.viewer);
      const state = async () =>
        Promise.all(
          [
            `select version, updated_at, last_activity_at from issues where id = '${one.id}'`,
            `select count(*) as total from issue_activity where issue_id = '${one.id}'`,
            `select count(*) as total from audit_logs where entity_id = '${one.id}'`,
            `select count(*) as total from issue_notifications where issue_id = '${one.id}'`,
          ].map((sql) => api.run(sql)),
        );
      const before = await state();
      await create("OTH", { parentId: one.id, relations: { blocks: [one.id] } });
      expect(await state()).toEqual(before);
    });

    test("one statement tells every other end, and none runs when no link changed", async () => {
      const sent = async (write: () => Promise<unknown>) => {
        statements.length = 0;
        await write();
        return statements.filter((sql) =>
          engine === "postgres" ? sql.includes("pg_notify") : sql.includes('"activity_parent"'),
        ).length;
      };
      const issue = await create("OTH");
      const plain = await sent(() => edit(issue, { title: "Another title" }));
      const add = { blocks: [one.id, two.id], relatedTo: [one.id] };
      expect(await sent(() => edit(issue, { relations: { add } }))).toBe(plain + 1);
      expect(await sent(() => edit(issue, { relations: { add } }))).toBe(plain);
      // In the same project the sub-issue's own event tells its parent.
      expect(await sent(() => edit(one, { parentId: two.id }))).toBe(plain);
    });
  });
}
