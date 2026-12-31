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
      const sibling = await api.project("OPS", research.id, api.admin.id);
      await api.grant("projects", sibling.id, api.viewer, "viewer");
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

    test("a grant to one project lists its people and nobody of the project beside it", async () => {
      expect(await people("projectKeys=OPS")).toContain(api.viewer.id);
      const lab = [api.admin.id, api.waiting.id].toSorted();
      for (const query of ["project=LAB", "projectKeys=LAB", "projectKeys=LAB&projectKeys=OPS"])
        expect((await people(query, api.waiting)).toSorted(), query).toEqual(lab);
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

    // Last, because it archives a project and changes the access mode.
    test("an archived project adds its people and an unknown key nobody, in both modes", async () => {
      await api.post("/projects/LAB/archive", {});
      for (const mode of ["organisation", "scoped"]) {
        await api.run(`update organisations set initiative_access_mode = '${mode}'`);
        const archived = await people("project=LAB");
        expect(archived, mode).toContain(api.waiting.id);
        expect(await people("projectKeys=LAB"), mode).toEqual(archived);
        expect(await people("projectKeys=NONE&projectKeys=LAB"), mode).toEqual(archived);
        expect(await people("projectKeys=NONE"), mode).toEqual([]);
      }
      await api.run("delete from project_memberships");
      await api.call(404, "/users?project=LAB", api.waiting);
      expect(await people("projectKeys=LAB", api.waiting)).toEqual([]);
    });
  });
}
