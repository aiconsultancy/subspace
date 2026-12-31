import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  documentsStack,
  type Doc,
  type DocumentsStack,
  type Named,
  type Page,
  type Place,
  type Problem,
  type Row,
  type Saved,
  type Versioned,
} from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Project = Versioned & { key: string; initiativeId: string | null };
type Documents = Page<Row> & { version: number; target: { id: string } };
type TextPage = { text: string; nextOffset: number | null; revision: number };

const titles = (page: Documents) => page.items.map(({ title }) => title);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`MCP documents on ${engine}`, () => {
    let stack: DocumentsStack;
    let initiative: Named;
    let nav: Place;
    let keys = 0;

    const newProject = async () => {
      const made = await stack.project(`M${++keys}`, initiative.id);
      return { kind: "project" as const, id: made.id, name: made.name };
    };
    const linked = (project: string) =>
      stack.tool<Documents>("subspace_list_project_documents", { project });
    const newIssue = (projectId: string) =>
      stack.post<Versioned>(
        "/issues",
        { projectId, title: "Plan", summary: "Has a document" },
        stack.admin,
        201,
      );

    beforeAll(async () => {
      stack = await documentsStack(engine);
      initiative = await stack.initiative("Atlas");
      nav = await newProject();
    }, 30_000);
    afterAll(() => stack?.close());

    test("completes a project and its document through MCP alone", async () => {
      const { tool } = stack;
      const found = await tool<Page<Named>>("subspace_list_initiative_catalogue", {
        search: "Atlas",
      });
      const project = await tool<Project>("subspace_create_project", {
        key: "GUIDE",
        name: "Field guide",
        initiativeId: found.items[0]!.id,
        leadId: stack.lead.id,
      });
      expect(project).toMatchObject({ key: "GUIDE", initiativeId: initiative.id, version: 1 });
      expect(project).not.toHaveProperty("description");

      const text = { title: "Route plan", content: `# Route\n\n${"界".repeat(199_000)}` };
      const made = await tool<Saved>("subspace_create_project_document", {
        project: "GUIDE",
        version: project.version,
        ...text,
      });
      expect(made).toMatchObject({
        outcome: "created",
        document: {
          title: text.title,
          version: 1,
          revisionNumber: 1,
          home: { kind: "project", id: project.id },
        },
      });
      expect(made.document).not.toHaveProperty("content");
      expect(Buffer.byteLength(JSON.stringify(made))).toBeLessThan(1024);
      const { id } = made.document;
      const list = await linked("GUIDE");
      expect(list).toMatchObject({
        items: [{ id, version: 1 }],
        target: { id: project.id },
        version: project.version + 1,
      });
      // The version beside the list is the one that the next document needs.
      const next = { version: list.version, title: "Second plan", content: "" };
      await tool("subspace_create_project_document", { project: project.id, ...next }, stack.lead);
      expect(titles(await linked("GUIDE")).sort()).toEqual(["Route plan", "Second plan"]);
      expect(await tool<Doc>("subspace_get_document", { document: id })).toMatchObject({
        ...made.document,
        content: text.content,
        createdBy: { userId: stack.admin.id },
      });

      const change = {
        document: id,
        version: 1,
        title: "Route plan",
        content: "# Shorter\n\n".padEnd(2048, "x"),
      };
      const updated = await tool<Saved>(
        "subspace_update_project_document",
        change,
        stack.contributor,
      );
      expect(updated).toMatchObject({
        outcome: "updated",
        document: { version: 2, revisionNumber: 2 },
      });
      expect(updated.document).not.toHaveProperty("content");
      expect(await tool("subspace_get_document", { document: id })).toMatchObject({
        content: change.content,
      });
      expect(await tool("subspace_list_document_revisions", { document: id })).toMatchObject({
        items: [{ number: 2, savedBy: { userId: stack.contributor.id } }, { number: 1 }],
      });
      expect(await tool("subspace_get_document", { document: id, revision: 1 })).toMatchObject({
        ...text,
        number: 1,
        documentVersion: 2,
        currentRevisionNumber: 2,
      });

      const archived = await tool("subspace_archive_document", { document: id });
      expect(archived).not.toHaveProperty("content");
      expect(archived).toMatchObject({
        id,
        version: 3,
        archivedAt: expect.any(String),
      });
      await tool("subspace_update_project_document", { ...change, version: 3 }, stack.admin, 409);
      const restored = await tool("subspace_unarchive_document", { document: id });
      expect(restored).not.toHaveProperty("content");
      expect(restored).toMatchObject({
        id,
        version: 4,
        archivedAt: null,
      });

      // The project's Documents view reads this route.
      const view = await stack.call<Documents>(200, "/projects/GUIDE/documents");
      expect(titles(view)).toEqual(["Route plan", "Second plan"]);
    });

    test("a refused call leaves no project and no document behind", async () => {
      const { admin, contributor, lead, tool, viewer, waiting } = stack;
      const project = { key: "ONCE", name: "Once", initiativeId: initiative.id };
      for (const by of [viewer, contributor, lead, waiting])
        await tool("subspace_create_project", project, by, 403);
      await tool("subspace_create_project", { ...project, initiativeId: undefined }, admin, 400);
      const projects = async () =>
        (await tool<Page<Project>>("subspace_list_projects", { q: "ONCE" })).items;
      expect(await projects()).toEqual([]);
      const made = await tool<Project>("subspace_create_project", project);
      expect(
        await tool<Problem>("subspace_create_project", { ...project, name: "Twice" }, admin, 409),
      ).toMatchObject({ detail: "A project already uses that key." });
      expect(await projects()).toMatchObject([{ id: made.id, name: "Once" }]);

      const host = await newProject();
      const document = { project: host.id, version: 1, title: "Only one", content: "One" };
      const create = "subspace_create_project_document";
      for (const [by, status] of [
        [viewer, 403],
        [contributor, 403],
        [waiting, 404],
      ] as const)
        await tool(create, document, by, status);
      await tool(create, { ...document, project: "NOWHERE" }, admin, 404);
      await tool(create, { ...document, version: undefined }, admin, 400);
      expect(await linked(host.id)).toMatchObject({ items: [], version: 1 });
      const { document: only } = await tool<Saved>(create, document);
      // As when a caller sends the same request again after losing its answer.
      expect(await tool<Problem>(create, document, admin, 409)).toMatchObject({
        detail: "The project version is stale.",
        currentVersion: 2,
      });
      expect(await linked(host.id)).toMatchObject({ items: [{ id: only.id }], version: 2 });

      const edit = { document: only.id, version: 1, title: "Only one", content: "Two" };
      const save = "subspace_update_project_document";
      await tool(save, edit, viewer, 403);
      await tool(save, edit, waiting, 404);
      await tool(save, edit);
      expect(await tool<Problem>(save, { ...edit, content: "Late" }, admin, 409)).toMatchObject({
        detail: "The document version is stale.",
        currentVersion: 2,
      });
      for (const name of ["subspace_archive_document", "subspace_unarchive_document"] as const)
        await tool(name, { document: only.id }, contributor, 403);
      expect(await tool<Doc>("subspace_get_document", { document: only.id })).toMatchObject({
        content: "Two",
        version: 2,
        archivedAt: null,
      });
    });

    test("the issue document tools work as they did, beside the other documents", async () => {
      const { admin, tool } = stack;
      const issue = await newIssue(nav.id);
      const spec = { issue: issue.id, type: "spec", title: "Spec", content: "One" };
      const made = await tool<Versioned & { reference: string }>("subspace_create_document", spec);
      const change = { baseRevision: 1, content: "Two" };
      const { reference } = made;
      expect(
        await tool("subspace_update_document", { document: reference, ...change }),
      ).toMatchObject({ revision: 2, title: "Spec", reference });
      for (const document of [reference, made.id]) {
        expect(await tool("subspace_get_document", { document })).toMatchObject({
          reference,
          revision: 2,
          content: "Two",
        });
        expect(await tool("subspace_get_document", { document, revision: 1 })).toMatchObject({
          number: 1,
          content: "One",
        });
        expect(await tool("subspace_list_document_revisions", { document })).toMatchObject({
          items: [{ number: 2 }, { number: 1 }],
        });
        const archived = await tool("subspace_archive_document", { document });
        expect(archived).toMatchObject({ archived: true });
        expect(archived).not.toHaveProperty("content");
        const restored = await tool("subspace_unarchive_document", { document });
        expect(restored).toMatchObject({ archived: false });
        expect(restored).not.toHaveProperty("content");
      }
      expect(await tool("subspace_list_documents", { issue: issue.id })).toMatchObject({
        items: [{ reference }],
      });

      // Each update tool refuses the other kind of document and changes nothing.
      const core = await stack.create(nav, "Core", "One");
      await tool("subspace_update_document", { document: core.id, ...change }, admin, 400);
      const whole = { version: 1, title: "Spec", content: "Three" };
      for (const document of [reference, made.id])
        await tool("subspace_update_project_document", { document, ...whole }, admin, 400);
      expect(await tool<Doc>("subspace_get_document", { document: core.id })).toEqual(core);
      expect(await tool("subspace_get_document", { document: reference })).toMatchObject({
        revision: 2,
      });
      for (const document of [crypto.randomUUID(), "NAV-DOC-999"])
        await tool("subspace_get_document", { document }, admin, 404);
    });

    test("reads any document's text in pages, at any revision", async () => {
      const { admin, tool } = stack;
      const first = "The first edition. ".repeat(200);
      const issue = await newIssue(nav.id);
      const ofIssue = await tool<Versioned>("subspace_create_document", {
        issue: issue.id,
        type: "general",
        title: "Long",
        content: first,
      });
      const ofProject = await stack.create(nav, "Long", first);
      const second = { title: "Long", content: "The second edition." };
      await tool("subspace_update_document", {
        document: ofIssue.id,
        baseRevision: 1,
        ...second,
      });
      await tool("subspace_update_project_document", {
        document: ofProject.id,
        version: 1,
        ...second,
      });
      for (const { id: reference } of [ofIssue, ofProject]) {
        const source = { kind: "document", reference };
        const read = (args: object) =>
          tool<TextPage>("subspace_read_text_page", { ...source, ...args });
        expect(await read({})).toEqual({
          text: second.content,
          offset: 0,
          nextOffset: null,
          revision: 2,
        } as TextPage);
        let text = "";
        for (let offset: number | null = 0; offset !== null;) {
          const page: TextPage = await read({ offset, revision: 1 });
          expect(page.revision).toBe(1);
          text += page.text;
          offset = page.nextOffset;
        }
        expect(text).toBe(first);
        await tool("subspace_read_text_page", { ...source, revision: 3 }, admin, 404);
        await tool("subspace_read_text_page", source, stack.waiting, 404);
      }
    });

    test("an initiative's document can be read, saved and archived", async () => {
      const { contributor, owner, tool } = stack;
      const atlas: Place = { kind: "initiative", ...initiative };
      const { id: document } = await stack.create(atlas, "Charter", "One");
      const save = { document, version: 1, title: "Charter", content: "Two" };
      await tool("subspace_update_project_document", save, contributor);
      expect(await tool("subspace_get_document", { document }, contributor)).toMatchObject({
        content: "Two",
        home: atlas,
      });
      await tool("subspace_archive_document", { document }, contributor, 403);
      await tool("subspace_archive_document", { document }, owner);
    });

    test("an agent works on documents, and a person makes projects and documents", async () => {
      const { tool } = stack;
      const agent = await stack.captain("alpha");
      await stack.grant("initiatives", initiative.id, agent, "contributor");
      const { id: document } = await stack.create(nav, "For the agent", "One");
      const list = await tool<Documents>("subspace_list_project_documents", { project: nav.id });
      const save = { document, version: 1, title: "For the agent", content: "By the agent" };
      expect(await tool("subspace_update_project_document", save, agent)).toMatchObject({
        document: { id: document, version: 2, revisionNumber: 2 },
      });
      expect(await tool("subspace_get_document", { document }, agent)).toMatchObject({
        lastSavedBy: { userId: agent.id, kind: "agent" },
      });
      await tool("subspace_archive_document", { document }, agent, 403);
      const another = { project: nav.id, version: list.version, title: "Another", content: "" };
      await tool("subspace_create_project_document", another, agent, 403);

      const setMode = (mode: string) =>
        stack.run(`update organisations set initiative_access_mode = '${mode}'`);
      const project = { key: "AGENT", name: "By an agent" };
      await tool("subspace_create_project", { ...project, initiativeId: null }, agent, 403);
      await setMode("organisation");
      try {
        for (const initiativeId of [null, initiative.id])
          await tool("subspace_create_project", { ...project, initiativeId }, agent, 403);
        const own = { key: "OWN", name: "By a member", initiativeId: null };
        expect(
          await tool<Project>("subspace_create_project", own, stack.contributor),
        ).toMatchObject({ key: "OWN", leadId: stack.contributor.id } as never);
      } finally {
        await setMode("scoped");
      }
      expect(await tool("subspace_list_projects", { q: "AGENT" })).toMatchObject({ items: [] });
    });
  });
}
