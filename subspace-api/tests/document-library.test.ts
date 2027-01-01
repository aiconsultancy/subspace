import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Template } from "../src/core-documents/template-schemas";
import {
  documentsStack,
  type Caller,
  type Doc,
  type DocumentsStack,
  type Page,
  type Place,
  type Problem,
  type Row,
  type Saved,
  type Versioned,
} from "./documents-stack";
import { acrossOrganisationLock, testDatabase } from "./entra-stack";

type Layout = typeof Template.Type;
type Templates = Page<Layout> & { canManage: boolean };
const templates = "/document-templates";
const favourites = "/me/document-favourites";
const path = (id: string) => `/documents/${id}`;
const template = (id: string) => `${templates}/${id}`;
const favourite = (id: string) => `${favourites}/${id}`;
const orgHome = { kind: "organisation" } as const;
const projectHome = (projectId: string) => ({ kind: "project", projectId });
const atHome = (home: Place) => `${templates}?homeKind=${home.kind}&homeId=${home.id}`;
const ids = <T extends { id: string }>({ items }: { items: readonly T[] }) =>
  items.map(({ id }) => id);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document library on ${engine}`, () => {
    let stack: DocumentsStack;
    let project: Place;
    let initiative: Place;
    let hidden: Place;
    let org: Layout;
    let local: Layout;
    let type: Versioned;

    const add = (home: object, title: string, member?: Caller, documentTypeId?: string) =>
      stack.post<Layout>(
        templates,
        { home, title, content: "First\r\nline", documentTypeId },
        member,
        201,
      );
    const list = (by?: Caller, route = templates) => stack.call<Templates>(200, route, by);
    const pinned = (by?: Caller, query = "") => stack.call<Page<Row>>(200, favourites + query, by);
    const pin = (id: string, by?: Caller, position?: object) =>
      stack.put(favourite(id), position ? { position } : undefined, by, 204);
    const unpin = (id: string, by?: Caller) => stack.call(204, favourite(id), by, "DELETE");
    const edit = (row: Layout, input: object, by?: Caller, status = 200) =>
      stack.put<Layout & Problem>(
        template(row.id),
        { title: row.title, content: row.content, version: row.version, ...input },
        by,
        status,
      );

    beforeAll(async () => {
      stack = await documentsStack(engine);
      initiative = { kind: "initiative", ...(await stack.initiative("Navigation library")) };
      project = { kind: "project", ...(await stack.project("LIB", initiative.id)) };
      hidden = { kind: "project", ...(await stack.project("HID", null, stack.admin.id)) };
      type = await stack.post<Versioned>(
        "/document-types",
        { name: "Checklist" },
        stack.admin,
        201,
      );
      org = await add(orgHome, "Organisation checklist", stack.admin, type.id);
      local = await add(projectHome(project.id), "Project checklist", stack.lead);
    });
    afterAll(() => stack?.close());

    test("lists applicable templates with scope, permissions and cursor paging", async () => {
      expect((await stack.call<{ features: string[] }>(200, "/me")).features).toEqual(
        expect.arrayContaining(["documentTemplates", "documentFavourites"]),
      );
      const secret = await add(projectHome(hidden.id), "Restricted checklist");
      const general = await list(stack.viewer);
      expect(ids(general)).toEqual([org.id, local.id]);
      expect(general.items[0]).not.toHaveProperty("content");
      expect(general.canManage).toBe(false);
      expect(general.items.every((item) => !item.canManage)).toBe(true);
      const lead = await list(stack.lead, atHome(project));
      expect(lead.canManage).toBe(true);
      expect(lead.items.find((item) => item.id === org.id)?.canManage).toBe(false);
      expect(lead.items.find((item) => item.id === local.id)?.canManage).toBe(true);
      expect(ids(await list(stack.owner, atHome(initiative)))).toEqual([org.id]);

      expect(await stack.call<Layout>(200, template(org.id), stack.viewer)).toMatchObject({
        content: "First\nline",
        documentTypeId: type.id,
        archivedAt: null,
        version: 1,
      });
      const first = await list(stack.viewer, `${atHome(project)}&limit=1`);
      expect(first.items).toHaveLength(1);
      expect(first.nextCursor).toBeString();
      const last = await list(stack.viewer, `${atHome(project)}&cursor=${first.nextCursor!}`);
      expect([...ids(first), ...ids(last)]).toEqual([org.id, local.id]);
      expect(last.nextCursor).toBeNull();
      await stack.call(400, `${atHome(initiative)}&cursor=${first.nextCursor!}`, stack.viewer);
      await stack.call(404, atHome(hidden), stack.viewer);
      await stack.call(404, template(secret.id), stack.viewer);
      await stack.call(403, templates, stack.waiting);
      expect(
        (await stack.call<Problem>(400, `${templates}?homeKind=project`)).errors.homeId,
      ).toBeArray();
    });

    test("enforces management rights and archive and version rules", async () => {
      const row = await add(projectHome(project.id), "Status report", stack.lead, type.id);
      const change = { title: "Status report", content: "", home: orgHome };
      await stack.post(templates, change, stack.lead, 403);
      await stack.post(
        templates,
        { ...change, home: projectHome(project.id) },
        stack.contributor,
        403,
      );
      await stack.post(templates, { ...change, home: projectHome(hidden.id) }, stack.lead, 404);
      await edit(row, { content: "Edited" }, stack.viewer, 403);
      await stack.post(`${template(row.id)}/archive`, undefined, stack.viewer, 403);
      const edited = await edit(row, { content: "Edited" }, stack.lead);
      expect(edited).toMatchObject({
        version: row.version + 1,
        content: "Edited",
        documentTypeId: type.id,
      });
      expect((await edit(row, { content: "" }, stack.lead, 409)).currentVersion).toBe(
        edited.version,
      );
      const cleared = await edit(edited, { documentTypeId: null }, stack.lead);
      expect(cleared.documentTypeId).toBeNull();

      const archive = () =>
        stack.post<Layout>(`${template(row.id)}/archive`, undefined, stack.lead);
      const archived = await archive();
      expect(archived.archivedAt).toBeString();
      expect(archived.version).toBe(cleared.version + 1);
      expect(await archive()).toEqual(archived);
      expect(ids(await list(stack.lead, atHome(project)))).not.toContain(row.id);
      expect(ids(await list(stack.lead, `${atHome(project)}&includeArchived=true`))).toContain(
        row.id,
      );
      expect(
        ids(await list(stack.viewer, `${atHome(project)}&includeArchived=true`)),
      ).not.toContain(row.id);
      await stack.call(404, template(row.id), stack.viewer);
      await edit(archived, { content: "Still archived" }, stack.lead, 409);
      const unarchive = () =>
        stack.post<Layout>(`${template(row.id)}/unarchive`, undefined, stack.lead);
      const restored = await unarchive();
      expect(restored).toMatchObject({ archivedAt: null, version: archived.version + 1 });
      expect(await unarchive()).toEqual(restored);
    });

    test("asks the same rights as creating a document in the project", async () => {
      const place = await stack.initiative("Rights");
      const made = await stack.project("RGT", place.id);
      const { id } = made;
      const row = await add(projectHome(id), "Rights checklist");
      const refused = async (by: Caller, status: number) => {
        const input = { title: "Refused", content: "", home: projectHome(id) };
        await stack.post("/documents", input, by, status);
        await stack.post(templates, input, by, status);
        await edit(row, { content: "Refused" }, by, status);
        await stack.post(`${template(row.id)}/archive`, undefined, by, status);
        const { version, archivedAt } = await stack.call<Layout>(200, template(row.id), by);
        expect({ version, archivedAt }).toEqual({ version: row.version, archivedAt: null });
      };
      await stack.grant("initiatives", place.id, stack.lead, "viewer");
      await refused(stack.lead, 403);
      expect(await list(stack.lead, atHome({ kind: "project", ...made }))).toMatchObject({
        canManage: false,
      });
      const { version } = await stack.call<Versioned>(200, `/initiatives/${place.id}`);
      await stack.post(`/initiatives/${place.id}/archive`, { version });
      await refused(stack.admin, 409);
    });

    test("copies templates with explicit overrides and validates the resolved home", async () => {
      const parent = await stack.create(project, "Parent");
      const fromOrg = (extra: object) =>
        stack.post(
          "/documents",
          { title: "Runbook", parentId: parent.id, templateId: org.id, ...extra },
          stack.lead,
          201,
        );
      const { document } = await fromOrg({});
      expect(document).toMatchObject({
        title: "Runbook",
        content: "First\nline",
        parentId: parent.id,
        documentType: { id: type.id },
      });
      expect(document).not.toHaveProperty("templateId");
      expect((await fromOrg({ content: "", documentTypeId: null })).document).toMatchObject({
        content: "",
        documentType: null,
      });
      expect((await fromOrg({ content: null })).document.content).toBe("");
      expect((await fromOrg({ templateId: local.id })).document.content).toBe("First\nline");
      const secondType = await stack.post<Versioned>(
        "/document-types",
        { name: "Runbook" },
        stack.admin,
        201,
      );
      expect(
        (await fromOrg({ content: "Overrides", documentTypeId: secondType.id })).document,
      ).toMatchObject({ content: "Overrides", documentType: { id: secondType.id } });

      const draft = {
        title: "Initiative runbook",
        home: { kind: "initiative", initiativeId: initiative.id },
      };
      expect(
        (await stack.post("/documents", { ...draft, templateId: org.id }, stack.owner, 201))
          .document.content,
      ).toBe("First\nline");
      const wrongHome = await stack.post<Problem>(
        "/documents",
        { ...draft, templateId: local.id },
        stack.owner,
        400,
      );
      expect(wrongHome.errors.templateId).toBeArray();
      for (const templateId of [crypto.randomUUID(), "bad-id"])
        expect(
          (await stack.post<Problem>("/documents", { ...draft, templateId }, stack.owner, 400))
            .errors.templateId,
        ).toBeArray();

      const disposable = await add(projectHome(project.id), "Starts a copy");
      const { document: copy } = await fromOrg({ templateId: disposable.id });
      await edit(disposable, { title: "Different template", content: "Replacement" });
      await stack.post(`${template(disposable.id)}/archive`);
      expect(await stack.call<Doc>(200, path(copy.id), stack.lead)).toEqual(copy);
      expect(
        (
          await stack.post<Problem>(
            "/documents",
            { title: "Archived template", parentId: parent.id, templateId: disposable.id },
            stack.lead,
            400,
          )
        ).errors.templateId,
      ).toBeArray();

      const retire = await stack.post<Versioned>(
        "/document-types",
        { name: "Old checklist" },
        stack.admin,
        201,
      );
      const withRetired = await add(orgHome, "Old defaults", stack.admin, retire.id);
      expect(withRetired.home).toEqual(orgHome);
      await stack.put(`/document-types/${retire.id}`, { version: retire.version, isActive: false });
      expect(
        (
          await stack.post<Problem>(
            "/documents",
            { ...draft, templateId: withRetired.id },
            stack.owner,
            400,
          )
        ).errors.documentTypeId,
      ).toBeArray();
      expect(
        (await fromOrg({ templateId: withRetired.id, documentTypeId: null })).document,
      ).toMatchObject({ documentType: null });
    });

    test("archives project access for management but preserves template and favourite reads", async () => {
      const archivedProject = {
        kind: "project" as const,
        ...(await stack.project("OLD", initiative.id)),
      };
      const row = await add(projectHome(archivedProject.id), "Old template", stack.lead);
      const doc = await stack.create(archivedProject, "Old project document");
      await stack.post(`/projects/${archivedProject.id}/archive`, {
        version: (await stack.call<Versioned>(200, `/projects/${archivedProject.id}`)).version,
      });
      expect(await stack.call<Layout>(200, template(row.id), stack.lead)).toMatchObject({
        canManage: false,
      });
      expect((await list(stack.lead, atHome(archivedProject))).canManage).toBe(false);
      await edit(row, { content: "Change" }, stack.lead, 409);
      await stack.post(`${template(row.id)}/archive`, undefined, stack.admin, 409);
      await stack.post(
        templates,
        { home: projectHome(archivedProject.id), title: "New", content: "" },
        stack.admin,
        409,
      );
      await pin(doc.id, stack.viewer);
      expect(ids(await pinned(stack.viewer))).toContain(doc.id);
      await unpin(doc.id, stack.viewer);
    });

    test("keeps each person's order private and supports repeatable writes and paging", async () => {
      const a = await stack.create(project, "A navigation note");
      const b = await stack.create(project, "B navigation note");
      const c = await stack.create(project, "C navigation note");
      const viewer = stack.viewer;
      await pin(a.id, viewer);
      await pin(b.id, viewer);
      await pin(b.id, viewer);
      await pin(c.id, viewer, { at: "first" });
      expect(ids(await pinned(viewer))).toEqual([c.id, a.id, b.id]);
      await pin(a.id, viewer, { after: b.id });
      await pin(a.id, viewer, { after: b.id });
      expect(ids(await pinned(viewer))).toEqual([c.id, b.id, a.id]);
      await pin(a.id, viewer, { before: c.id });
      await pin(c.id, viewer, { at: "last" });
      expect(ids(await pinned(viewer))).toEqual([a.id, b.id, c.id]);
      await pin(b.id, viewer);
      expect(ids(await pinned(viewer))).toEqual([a.id, b.id, c.id]);

      const first = await pinned(viewer, "?limit=1");
      expect(first.totalCount).toBe(3);
      expect(ids(first)).toEqual([a.id]);
      const continuePage = `?cursor=${first.nextCursor!}`;
      expect(ids(await pinned(viewer, continuePage))).toEqual([b.id, c.id]);
      await stack.call(400, favourites + continuePage, stack.lead);
      expect(ids(await pinned(stack.lead))).toEqual([]);
      const page = await stack.call<Page<Row & { snippet: string | null }>>(
        200,
        "/documents",
        viewer,
      );
      const favouriteRow = first.items[0]!;
      expect(favouriteRow).not.toHaveProperty("snippet");
      expect(page.items.find((row) => row.id === a.id)).toEqual({
        ...favouriteRow,
        snippet: null,
      });
      for (const position of [
        { before: a.id },
        { before: b.id, at: "first" },
        { after: crypto.randomUUID() },
      ]) {
        const problem = await stack.put<Problem>(favourite(a.id), { position }, viewer, 400);
        expect(problem.errors.position).toBeArray();
      }

      await stack.put(favourite(a.id), { userId: viewer.id }, stack.lead, 400);
      await pin(b.id, stack.lead);
      await unpin(b.id, stack.lead);
      await unpin(b.id, stack.lead);
      expect(ids(await pinned(viewer))).toEqual([a.id, b.id, c.id]);
      await stack.post(`${path(b.id)}/archive`);
      expect((await pinned(viewer)).items[1]).toMatchObject({
        id: b.id,
        archivedAt: expect.any(String),
      });
      const move = async (doc: Doc, home: Place) => {
        const { version } = await stack.call<Doc>(200, path(doc.id));
        await stack.put(`${path(doc.id)}/home`, { version, home: projectHome(home.id) });
      };
      await move(b, hidden);
      expect(await pinned(viewer)).toMatchObject({ totalCount: 2 });
      expect(ids(await pinned(viewer))).toEqual([a.id, c.id]);
      await stack.put(favourite(b.id), {}, viewer, 404);
      expect(
        (await stack.put<Problem>(favourite(a.id), { position: { before: b.id } }, viewer, 400))
          .errors.position,
      ).toBeArray();
      await move(b, project);
      expect(ids(await pinned(viewer))).toEqual([a.id, b.id, c.id]);
      await unpin(b.id, viewer);
      expect(ids(await pinned(viewer))).toEqual([a.id, c.id]);
      await unpin(a.id, viewer);
      await unpin(c.id, viewer);
    });

    test("re-spaces ranks inside one favourite list and excludes issue documents", async () => {
      const first = await stack.create(project, "First option");
      const second = await stack.create(project, "Second option");
      const third = await stack.create(project, "Third option");
      await pin(first.id, stack.lead);
      await pin(second.id, stack.lead);
      await pin(second.id, stack.viewer);
      await pin(first.id, stack.viewer);
      await stack.run(
        `update document_favourites set rank = 1 where user_id = '${stack.lead.id}' and document_id = '${first.id}'`,
      );
      await stack.run(
        `update document_favourites set rank = 2 where user_id = '${stack.lead.id}' and document_id = '${second.id}'`,
      );
      await pin(third.id, stack.lead, { after: first.id });
      expect(ids(await pinned(stack.lead))).toEqual([first.id, third.id, second.id]);
      expect(ids(await pinned(stack.viewer))).toEqual([second.id, first.id]);
      for (const id of [first.id, second.id]) {
        await unpin(id, stack.lead);
        await unpin(id, stack.viewer);
      }
      await unpin(third.id, stack.lead);

      const issue = await stack.post<Versioned>(
        "/issues",
        {
          title: "Issue with a document",
          summary: "Issue with a document",
          projectId: project.id,
        },
        stack.admin,
        201,
      );
      const route = `/issues/${issue.id}/documents`;
      const issueInput = { title: "Issue document", content: "", type: "general" };
      const doc = await stack.post<{ id: string }>(route, issueInput, stack.admin, 201);
      await stack.put(favourite(doc.id), undefined, stack.admin, 404);
      const copied = await stack.post<{ content: string; documentTypeId: string | null }>(
        route,
        { ...issueInput, templateId: org.id },
        stack.admin,
        201,
      );
      expect(copied).toMatchObject({ content: "", documentTypeId: null });
      expect(ids(await pinned())).not.toContain(doc.id);
    });

    test("uses the same scope in MCP and for fleet agents", async () => {
      const agent = await stack.captain("library");
      const query = { homeKind: "project", homeId: project.id };
      await stack.tool("subspace_list_document_templates", query, agent, 403);
      await stack.grant("initiatives", initiative.id, agent, "contributor");
      const result = await stack.tool<Templates>("subspace_list_document_templates", query, agent);
      expect(result.items).toEqual((await list(agent, atHome(project))).items);
      expect(result.canManage).toBe(false);
      await stack.tool(
        "subspace_list_document_templates",
        { ...query, homeId: hidden.id },
        agent,
        404,
      );
      await stack.call(404, atHome(hidden), agent);
      await stack.post(
        templates,
        { home: projectHome(project.id), title: "Agent template", content: "" },
        agent,
        403,
      );
      const version = (await stack.call<Versioned>(200, `/projects/${project.id}`)).version;
      const args = { project: "LIB", version, title: "From MCP", templateId: org.id };
      await stack.tool("subspace_create_project_document", args, agent, 403);
      const { document } = await stack.tool<Saved>(
        "subspace_create_project_document",
        args,
        stack.lead,
      );
      expect(document).toMatchObject({ title: "From MCP", version: 1 });
      expect(await stack.tool("subspace_get_document", { document: document.id })).toMatchObject({
        content: "First\nline",
        documentType: { id: type.id },
      });
      await pin(document.id, agent);
      expect(ids(await pinned(agent))).toEqual([document.id]);
      expect(ids(await pinned(stack.lead))).toEqual([]);
      const secret = await stack.create(hidden, "Hidden from the fleet");
      await stack.put(favourite(secret.id), undefined, agent, 404);
    });

    if (engine === "postgres") {
      test("a favourite write sees access granted while waiting for the organisation lock", async () => {
        const document = await stack.create(project, "Favourite access");
        const response = await acrossOrganisationLock(
          stack.databaseUrl!,
          stack.organisationId,
          () => stack.send(favourite(document.id), stack.waiting, "PUT"),
          () =>
            stack.run(`insert into initiative_memberships (organisation_id, initiative_id, user_id, role)
              values ('${stack.organisationId}', '${initiative.id}', '${stack.waiting.id}', 'viewer')`),
        );
        expect(response?.status).toBe(204);
        expect(ids(await pinned(stack.waiting))).toEqual([document.id]);
        await unpin(document.id, stack.waiting);
        await stack.run(`delete from initiative_memberships
          where initiative_id = '${initiative.id}' and user_id = '${stack.waiting.id}'`);
      });

      test("a locked favourite list delays only that member's pin", async () => {
        const document = await stack.create(project, "Favourite list lock");
        await stack.run("begin");
        const pending: Promise<unknown>[] = [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        let checking = true;
        try {
          await stack.run("select id from organisations for share");
          await stack.run(`select id from users where id = '${stack.lead.id}' for no key update`);
          const sameMember = pin(document.id, stack.lead).then(
            () => "pinned",
            (error: unknown) => ({ error }),
          );
          const otherMember = pin(document.id, stack.admin);
          pending.push(sameMember, otherMember);
          const blocked = async () => {
            while (checking) {
              const rows = await stack.run(`
                select pid from pg_locks
                where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
              `);
              if (rows.length) return "waiting";
              await Bun.sleep(10);
            }
            return undefined;
          };
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("Timed out checking favourite locks.")),
              5000,
            );
          });
          await Promise.race([otherMember, deadline]);
          const state = await Promise.race([sameMember, blocked(), deadline]);
          expect(state).toBe("waiting");
        } finally {
          checking = false;
          clearTimeout(timer);
          await stack.run("rollback");
          await Promise.allSettled(pending);
        }
        expect(ids(await pinned(stack.admin))).toContain(document.id);
        expect(ids(await pinned(stack.lead))).toContain(document.id);
        await unpin(document.id, stack.admin);
        await unpin(document.id, stack.lead);
      });
    }

    test("dates template changes and keeps the date when reading or copying", async () => {
      const made = await add(projectHome(project.id), "Launch checklist", stack.lead);
      expect(new Date(made.updatedAt).toISOString()).toBe(made.updatedAt);

      // Times are kept to the millisecond, so let one pass before each change.
      const later = async (previous: Layout, change: () => Promise<Layout>) => {
        await Bun.sleep(2);
        const row = await change();
        expect(Date.parse(row.updatedAt)).toBeGreaterThan(Date.parse(previous.updatedAt));
        return row;
      };
      const renamed = await later(made, () =>
        edit(made, { title: "Flight checklist" }, stack.lead),
      );
      const revised = await later(renamed, () =>
        edit(renamed, { content: "Check the logs." }, stack.lead),
      );
      const typed = await later(revised, () =>
        edit(revised, { documentTypeId: type.id }, stack.lead),
      );

      const read = () => stack.call<Layout>(200, template(made.id), stack.lead);
      expect((await read()).updatedAt).toBe(typed.updatedAt);
      expect((await list(stack.lead)).items.find(({ id }) => id === made.id)?.updatedAt).toBe(
        typed.updatedAt,
      );
      await stack.post(
        "/documents",
        { title: "Launch", home: projectHome(project.id), templateId: made.id },
        stack.lead,
        201,
      );
      expect((await read()).updatedAt).toBe(typed.updatedAt);

      const archived = await later(typed, () =>
        stack.post<Layout>(`${template(made.id)}/archive`, undefined, stack.lead),
      );
      await later(archived, () =>
        stack.post<Layout>(`${template(made.id)}/unarchive`, undefined, stack.lead),
      );
    });
  });
}
