/** One people request names several projects, in place of one request for each. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Caller, documentsStack, type DocumentsStack, type Engine } from "./documents-stack";
import { testDatabase } from "./entra-stack";
import { statementTracer } from "./statement-tracer";

type People = { items: { id: string }[]; nextCursor: string | null };

for (const engine of ["sqlite", "postgres"] satisfies Engine[]) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`people by projects on ${engine}`, () => {
    const statements: string[] = [];
    const tracer = statementTracer((sql) => statements.push(sql));
    let api: DocumentsStack;
    const people = async (query: string, by?: Caller) =>
      (await api.call<People>(200, `/users?${query}`, by)).items.map(({ id }) => id);

    beforeAll(async () => {
      api = await documentsStack(engine, tracer);
      await api.project("NAV", (await api.initiative("Work")).id);
      const input = { name: "Research", ownerId: api.admin.id };
      const research = await api.post<{ id: string }>("/initiatives", input, api.admin, 201);
      const lab = await api.project("LAB", research.id, api.admin.id);
      // Their only access is to this project.
      await api.grant("projects", lab.id, api.waiting, "viewer");
    }, 60_000);
    afterAll(() => api?.close());

    test("lists everyone who reaches any of them once, from one load of access", async () => {
      const each = [...(await people("project=NAV")), ...(await people("project=LAB"))];
      expect(each).toContain(api.viewer.id);
      expect(each).toContain(api.waiting.id);
      statements.length = 0;
      const both = await people("projectKeys=NAV&projectKeys=lab");
      const loads = statements.filter((sql) => sql.includes('"initiative_access_mode"'));
      expect(loads).toHaveLength(1);
      expect(both.toSorted()).toEqual([...new Set(each)].toSorted());
    });

    test("a project the caller cannot see adds nobody, like one that does not exist", async () => {
      const seen = await people("project=NAV", api.viewer);
      expect(seen).not.toContain(api.waiting.id);
      for (const other of ["LAB", "NONE"])
        expect(await people(`projectKeys=NAV&projectKeys=${other}`, api.viewer)).toEqual(seen);
      expect(await people("projectKeys=LAB", api.viewer)).toEqual([]);
    });

    test("a cursor continues only its own projects, and one kind of scope is named", async () => {
      const path = "/users?projectKeys=NAV&projectKeys=LAB";
      const first = await api.call<People>(200, `${path}&limit=2`);
      const rest = await api.call<People>(200, `${path}&cursor=${first.nextCursor}`);
      expect([...first.items, ...rest.items]).toEqual((await api.call<People>(200, path)).items);
      await api.call(400, `/users?projectKeys=NAV&cursor=${first.nextCursor}`);
      for (const scope of [
        "project=NAV",
        "decisionAssignees=true",
        "view=initiativeAccess",
        `reviewInitiative=${crypto.randomUUID()}`,
      ])
        await api.call(400, `${path}&${scope}`);
    });
  });
}
