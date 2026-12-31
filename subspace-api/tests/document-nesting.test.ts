import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
import { testDatabase } from "./entra-stack";

const path = (id: string) => `/documents/${id}`;
const ids = ({ items }: Page<Row>) => items.map(({ id }) => id);
const named = ({ kind, id }: Place) =>
  kind === "project" ? { kind, projectId: id } : { kind, initiativeId: id };
const listedIn = ({ kind, id }: Place) => `/documents?homeKind=${kind}&homeId=${id}`;

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document nesting on ${engine}`, () => {
    let stack: DocumentsStack;
    let project: Place;
    let initiative: Place;

    const get = (id: string, by?: Caller) => stack.call<Doc>(200, path(id), by);
    const child = async (parent: Doc, title: string) =>
      (await stack.post("/documents", { title, parentId: parent.id }, stack.admin, 201)).document;
    const children = (parent: Doc, flags = "") =>
      stack.call<Page<Row>>(200, `/documents?parentId=${parent.id}&sort=position${flags}`);
    const reparent = (doc: Doc, parent: Doc | null, position?: object, by?: Caller) =>
      stack.put(
        `${path(doc.id)}/parent`,
        { version: doc.version, parentId: parent?.id ?? null, position },
        by,
      );
    const archive = (doc: Doc, choice = "") => stack.post<Doc>(`${path(doc.id)}/archive${choice}`);
    const unarchive = (doc: Doc) => stack.post<Doc>(`${path(doc.id)}/unarchive`);
    const parentError = (doc: Doc, parentId: string | null, status: number, by?: Caller) =>
      stack.put<Problem>(`${path(doc.id)}/parent`, { version: doc.version, parentId }, by, status);
    const home = async (key: string): Promise<Place> => {
      const { id, name } = await stack.project(key, initiative.id);
      return { kind: "project", id, name };
    };

    beforeAll(async () => {
      stack = await documentsStack(engine);
      initiative = { kind: "initiative", ...(await stack.initiative("Navigation")) };
      project = await home("NAV");
    });
    afterAll(() => stack?.close());

    test("lists a level at a time, preserves the flat default, and returns its ancestor path", async () => {
      const me = await stack.call<{ features: string[] }>(200, "/me");
      expect(me.features).toContain("documentNesting");
      const source = `${listedIn(project)}&q=Compass`;
      const root = await stack.create(project, "Compass");
      const first = await child(root, "Compass base");
      const second = (
        await stack.post(
          "/documents",
          {
            title: "Compass ring",
            parentId: root.id,
            home: named(project),
          },
          stack.lead,
          201,
        )
      ).document;
      const needle = await child(second, "Compass needle");
      expect((await get(root.id)).parentId).toBeNull();
      expect((await get(root.id)).childCount).toBe(2);
      expect(needle).toMatchObject({
        parentId: second.id,
        childCount: 0,
        home: project,
        path: [
          { id: root.id, title: root.title },
          { id: second.id, title: second.title },
        ],
      });
      const flat = await stack.call<Page<Row>>(200, source);
      expect(flat.totalCount).toBe(4);
      expect(ids(flat).sort()).toEqual([root.id, first.id, second.id, needle.id].sort());
      expect(
        ids(await stack.call<Page<Row>>(200, `${source}&parentId=none&sort=position`)),
      ).toEqual([root.id]);
      const page = await children(root, "&limit=1");
      expect(page.items[0]).toMatchObject({ id: first.id, parentId: root.id, childCount: 0 });
      expect(page.totalCount).toBe(2);
      expect(page.nextCursor).toBeString();
      const last = await children(root, `&limit=1&cursor=${page.nextCursor!}`);
      expect(last.items[0]).toMatchObject({ id: second.id, childCount: 1 });
      expect(last.nextCursor).toBeNull();
      expect(ids(await children(root, "&direction=desc"))).toEqual([second.id, first.id]);
      await stack.call(
        400,
        `/documents?parentId=${second.id}&sort=position&cursor=${page.nextCursor!}`,
      );

      await stack.put(path(root.id), { title: "New compass", content: "", version: root.version });
      expect((await get(needle.id)).path[0]).toEqual({ id: root.id, title: "New compass" });
    });

    test("moves and orders siblings with the usual save rights and version", async () => {
      const root = await stack.create(project, "Watch");
      let a = await child(root, "A");
      let b = await child(root, "B");
      let c = await child(root, "C");
      const change = await reparent(c, root, { at: "first" }, stack.contributor);
      expect(change).toMatchObject({
        outcome: "updated",
        document: {
          version: c.version + 1,
          revisionNumber: c.revisionNumber,
          lastSavedAt: c.lastSavedAt,
        },
      });
      c = change.document;
      expect(ids(await children(root))).toEqual([c.id, a.id, b.id]);
      a = (await reparent(a, root, { after: b.id })).document;
      expect(ids(await children(root))).toEqual([c.id, b.id, a.id]);
      b = (await reparent(b, root, { before: c.id })).document;
      expect(ids(await children(root))).toEqual([b.id, c.id, a.id]);
      a = (await reparent(a, null, { at: "first" })).document;
      const top = await stack.call<Page<Row>>(
        200,
        `${listedIn(project)}&parentId=none&sort=position`,
      );
      expect(top.items[0]?.id).toBe(a.id);
      b = (await reparent(b, root, { at: "last" })).document;
      expect(ids(await children(root))).toEqual([c.id, b.id]);
      expect((await reparent(b, root)).outcome).toBe("unchanged");
      expect((await parentError({ ...b, version: 1 }, root.id, 409)).currentVersion).toBe(
        b.version,
      );
      await parentError(b, null, 403, stack.viewer);

      for (const position of [{ before: a.id }, { after: b.id }, { before: c.id, at: "first" }]) {
        const answer = await stack.put<Problem>(
          `${path(b.id)}/parent`,
          {
            version: b.version,
            parentId: root.id,
            position,
          },
          stack.admin,
          400,
        );
        expect(answer.errors.position).toBeArray();
      }

      // Exhaust the gap to exercise the same re-spacing path as issues.
      const d = await child(root, "D");
      await stack.run(`update project_documents set rank = 10 where id = '${c.id}'`);
      await stack.run(`update project_documents set rank = 11 where id = '${b.id}'`);
      await reparent(d, root, { after: c.id });
      expect(ids(await children(root))).toEqual([c.id, d.id, b.id]);
      expect((await get(c.id)).version).toBe(c.version);
      expect((await get(b.id)).version).toBe(b.version);
    });

    test("refuses loops, depth overflow, mismatched and archived parents, and home-less pages", async () => {
      const root = await stack.create(initiative, "Overview");
      const level2 = await child(root, "Section");
      const level3 = await child(level2, "Leaf");
      const level4 = await child(level3, "Detail");
      const level5 = await child(level4, "Maximum depth");
      expect(level5.path.map(({ id }) => id)).toEqual([root.id, level2.id, level3.id, level4.id]);
      const createError = (parentId: string, fields = {}) =>
        stack.post<Problem>(
          "/documents",
          { title: "Rejected", parentId, ...fields },
          stack.admin,
          400,
        );
      expect((await createError(level5.id)).errors.parentId?.[0]).toMatch(/five levels/);
      expect((await parentError(root, level3.id, 400)).errors.parentId?.[0]).toMatch(/loop/);
      expect((await parentError(root, root.id, 400)).errors.parentId?.[0]).toMatch(/loop/);

      const other = await stack.create(initiative, "Another branch");
      const branch = await child(other, "Another leaf");
      expect((await parentError(other, level4.id, 400)).errors.parentId?.[0]).toMatch(
        /five levels/,
      );
      expect((await get(branch.id)).parentId).toBe(other.id);
      const elsewhere = await stack.create(project, "Different home");
      expect((await parentError(other, elsewhere.id, 400)).errors.parentId?.[0]).toMatch(
        /same .*home/,
      );
      expect((await createError(root.id, { home: named(project) })).errors.parentId?.[0]).toMatch(
        /same .*home/,
      );
      await archive(elsewhere);
      expect((await createError(elsewhere.id)).errors.parentId?.[0]).toMatch(/active/);
      await archive(branch);
      await parentError(await get(branch.id), null, 409);

      const legacy = await stack.create(project, "Legacy page");
      await stack.run(
        `update project_documents set home_project_id = null where id = '${legacy.id}'`,
      );
      expect(await get(legacy.id)).toMatchObject({
        home: null,
        parentId: null,
        childCount: 0,
        path: [],
      });
      expect((await createError(legacy.id)).errors.parentId?.[0]).toMatch(/home/);
      const legacyParent = await stack.create(project, "Project page");
      expect((await parentError(legacy, legacyParent.id, 400)).errors.parentId?.[0]).toMatch(
        /home/,
      );
    });

    test("uses the same visibility and writes as the document home, including for agents", async () => {
      const hidden = {
        kind: "project" as const,
        ...(await stack.project("HID", null, stack.admin.id)),
      };
      const hiddenDoc = await stack.create(hidden, "Hidden");
      const root = await stack.create(project, "Project page");
      const leaf = await child(root, "Project subpage");
      const missing = await parentError(leaf, crypto.randomUUID(), 404, stack.contributor);
      const secret = await parentError(leaf, hiddenDoc.id, 404, stack.contributor);
      expect(secret).toEqual(missing);
      const createHidden = await stack.post<Problem>(
        "/documents",
        { title: "Subpage", parentId: hiddenDoc.id },
        stack.contributor,
        404,
      );
      expect(createHidden.errors).toEqual(missing.errors);
      expect(
        ids(
          await stack.call<Page<Row>>(
            200,
            `/documents?parentId=${hiddenDoc.id}`,
            stack.contributor,
          ),
        ),
      ).toEqual([]);
      expect(
        (await parentError(hiddenDoc, root.id, 404, stack.contributor)).errors.reference,
      ).toBeArray();
      const agent = await stack.captain("navigator");
      await parentError(leaf, null, 404, agent);
      await stack.grant("initiatives", initiative.id, agent, "contributor");
      expect((await reparent(leaf, null, undefined, agent)).document.parentId).toBeNull();
      await stack.post("/documents", { title: "Agent page", parentId: root.id }, agent, 403);
      await stack.post(`${path(root.id)}/archive`, undefined, agent, 403);

      const restorePath = `/projects/${hidden.id}`;
      const projectVersion = async () => (await stack.call<Versioned>(200, restorePath)).version;
      await stack.post(`${restorePath}/archive`, { version: await projectVersion() });
      expect((await get(hiddenDoc.id)).childCount).toBe(0);
      await parentError(hiddenDoc, null, 409);
      await stack.post(
        "/documents",
        { title: "Archived home", parentId: hiddenDoc.id },
        stack.admin,
        409,
      );

      const archivedInitiative = {
        kind: "initiative" as const,
        ...(await stack.initiative("Archived branch")),
      };
      const page = await stack.create(archivedInitiative, "Authorised page");
      const initiativePath = `/initiatives/${archivedInitiative.id}`;
      await stack.post(`${initiativePath}/archive`, {
        version: (await stack.call<Versioned>(200, initiativePath)).version,
      });
      await parentError(page, null, 409);
      await stack.post(
        "/documents",
        { title: "Archived initiative", parentId: page.id },
        stack.admin,
        409,
      );
    });

    test("keeps issue documents out of the tree and preserves their ordinary routes", async () => {
      const root = await stack.create(project, "Project outline");
      const issue = await stack.post<Versioned>(
        "/issues",
        {
          title: "An issue",
          summary: "An issue",
          projectId: project.id,
        },
        stack.admin,
        201,
      );
      const doc = await stack.post<{ id: string; reference: string }>(
        `/issues/${issue.id}/documents`,
        {
          title: "Issue outline",
          type: "general",
          content: "Text",
        },
        stack.admin,
        201,
      );
      expect((await parentError(root, doc.id, 400)).errors.parentId?.[0]).toMatch(
        /Issue documents/,
      );
      expect(
        (
          await stack.post<Problem>(
            "/documents",
            { title: "Child", parentId: doc.id },
            stack.admin,
            400,
          )
        ).errors.parentId?.[0],
      ).toMatch(/Issue documents/);
      for (const reference of [doc.id, doc.reference]) {
        const issueDoc = { ...root, id: reference };
        expect((await parentError(issueDoc, root.id, 400)).errors.reference?.[0]).toMatch(
          /Issue documents/,
        );
      }
      expect(await stack.call(200, path(doc.id))).not.toHaveProperty("parentId");
      await stack.post(`${path(doc.id)}/archive?children=archive`, undefined, stack.admin, 400);
      await stack.post(`${path(doc.id)}/archive?version=2`, undefined, stack.admin, 409);
      await stack.post(`${path(doc.id)}/archive`);
      await stack.post(`${path(doc.reference)}/unarchive?version=1`, undefined, stack.admin, 409);
      await stack.post(`${path(doc.id)}/unarchive?version=2`);
    });

    test("a stale archive or unarchive leaves the moved branch alone", async () => {
      const area = await home("VRS");
      const parent = await stack.create(area, "Folder");
      const branch = await stack.create(area, "Notes");
      const leaf = await child(branch, "Detail");
      await reparent(branch, parent);
      const current = await get(branch.id);
      expect(current.version).toBeGreaterThan(branch.version);
      const url = path(branch.id);
      await stack.post(
        url + "/archive?children=archive&version=" + branch.version,
        undefined,
        stack.admin,
        409,
      );
      expect(await get(branch.id)).toEqual(current);
      expect((await get(leaf.id)).archivedAt).toBeNull();
      const archived = await archive(current, "?children=archive&version=" + current.version);
      await stack.post(url + "/unarchive?version=" + current.version, undefined, stack.admin, 409);
      expect(await get(branch.id)).toEqual(archived);
      const restored = await stack.post<Doc>(url + "/unarchive?version=" + archived.version);
      expect(restored.archivedAt).toBeNull();
    });

    test("requires an archive choice, restores one page, and lifts children in order", async () => {
      const area = await home("ARC");
      const outer = await stack.create(area, "Outer");
      const parent = await child(outer, "News");
      const first = await child(parent, "First page");
      const grandchild = await child(first, "Detail");
      const already = await child(parent, "Already archived");
      const before = await archive(already);
      const conflict = await stack.post<Problem>(
        `${path(parent.id)}/archive`,
        undefined,
        stack.admin,
        409,
      );
      expect(conflict.detail).toMatch(/children=archive or children=moveUp/);
      expect(conflict.errors.children).toBeArray();
      expect((await get(parent.id)).childCount).toBe(1);
      expect((await get(grandchild.id)).archivedAt).toBeNull();

      const archived = await archive(parent, "?children=archive");
      expect(archived.childCount).toBe(0);
      expect(await get(first.id)).toMatchObject({ archivedAt: archived.archivedAt, version: 2 });
      expect(await get(grandchild.id)).toMatchObject({
        archivedAt: archived.archivedAt,
        version: 2,
      });
      expect(await get(already.id)).toEqual(before);
      const restored = await unarchive(first);
      expect(restored).toMatchObject({ archivedAt: null, parentId: null, childCount: 0, path: [] });
      expect(await unarchive(grandchild)).toMatchObject({ archivedAt: null, parentId: first.id });
      expect(await unarchive(parent)).toMatchObject({ parentId: outer.id, childCount: 0 });
      expect(await unarchive(already)).toMatchObject({ parentId: parent.id, archivedAt: null });

      const next = await child(outer, "Next sibling");
      const lifted = await child(parent, "Lifted");
      const below = await child(lifted, "Stays below");
      await reparent(lifted, parent, { at: "first" });
      await archive(parent, "?children=moveUp");
      expect(ids(await children(outer))).toEqual([lifted.id, already.id, next.id]);
      expect((await children(outer, "&includeArchived=true")).totalCount).toBe(4);
      expect(await get(lifted.id)).toMatchObject({ parentId: outer.id, childCount: 1, version: 3 });
      expect(await get(below.id)).toMatchObject({
        parentId: lifted.id,
        version: 1,
        path: [
          { id: outer.id, title: outer.title },
          { id: lifted.id, title: lifted.title },
        ],
      });
      expect(await get(parent.id)).toMatchObject({ childCount: 0 });
      expect((await get(next.id)).version).toBe(next.version);

      await archive(outer, "?children=moveUp");
      const top = await stack.call<Page<Row>>(200, `${listedIn(area)}&parentId=none&sort=position`);
      expect(ids(top)).toEqual([lifted.id, already.id, next.id, first.id]);
      expect(await unarchive(outer)).toMatchObject({ childCount: 0, parentId: null });
    });

    test("continues a page by position after lifting re-spaces its siblings", async () => {
      const root = await stack.create(project, "Paged");
      const [a, parent, c, d] = [
        await child(root, "A"),
        await child(root, "Parent"),
        await child(root, "C"),
        await child(root, "D"),
      ];
      // Twenty halvings use up the gap before the parent, so the twenty-first child re-spaces it.
      for (let number = 1; number <= 21; number++) await child(parent, `Page ${number}`);
      const page = await children(root, "&limit=3");
      expect(ids(page)).toEqual([a.id, parent.id, c.id]);
      const atParent = await children(root, "&limit=2");
      await archive(parent, "?children=moveUp");
      expect(ids(await children(root, `&cursor=${page.nextCursor!}`))).toEqual([d.id]);
      // An archived page keeps its place, so a list read as far as it goes on from there.
      expect(ids(await children(root, `&cursor=${atParent.nextCursor!}`))).toEqual([c.id, d.id]);
    });

    test("moves the subtree, including archived descendants, atomically and links its project", async () => {
      const target = await home("DST");
      const existing = await stack.create(target, "Existing");
      const source = await stack.create(initiative, "Source");
      const moved = await child(source, "Moved page");
      const active = await child(moved, "Active child");
      const inactive = await child(active, "Archived leaf");
      const archived = await archive(inactive);
      const input = { home: named(target), version: moved.version };
      const move = `${path(moved.id)}/home`;
      await stack.put(move, input, stack.owner, 403);
      await stack.put(move, input, stack.lead, 403);

      await stack.run(
        `update project_documents set version = 2147483647 where id = '${inactive.id}'`,
      );
      await stack.put(move, input, stack.admin, 409);
      expect(await get(moved.id)).toEqual({ ...moved, childCount: 1 });
      expect(await get(active.id)).toMatchObject({ home: initiative, parentId: moved.id });
      expect(
        ids(await stack.call<Page<Row>>(200, `/document-references/project/${target.id}`)),
      ).toEqual([existing.id]);
      await stack.run(
        `update project_documents set version = ${archived.version} where id = '${inactive.id}'`,
      );

      const result = await stack.put(move, input);
      expect(result).toMatchObject({
        outcome: "updated",
        document: {
          parentId: null,
          path: [],
          home: target,
          childCount: 1,
          version: 2,
          revisionNumber: 1,
        },
      });
      expect(await get(source.id)).toMatchObject({ childCount: 0 });
      expect(await get(active.id)).toMatchObject({ parentId: moved.id, home: target, version: 2 });
      expect(await get(inactive.id)).toMatchObject({
        parentId: active.id,
        home: target,
        archivedAt: archived.archivedAt,
        version: archived.version + 1,
      });
      const links = await stack.call<Page<Row> & { version: number }>(
        200,
        `/document-references/project/${target.id}`,
      );
      expect(ids(links).sort()).toEqual([existing.id, moved.id, active.id, inactive.id].sort());
      expect(links.version).toBe(3);
      expect(
        ids(await stack.call<Page<Row>>(200, `${listedIn(target)}&parentId=none&sort=position`)),
      ).toEqual([existing.id, moved.id]);
      expect((await stack.put(move, { ...input, version: result.document.version })).outcome).toBe(
        "unchanged",
      );
    });

    test("serialises competing parents, depth increases and archive versus child creation", async () => {
      const a = await stack.create(project, "Race A");
      const b = await stack.create(project, "Race B");
      const move = (doc: Doc, parent: Doc | null) =>
        stack.send(`${path(doc.id)}/parent`, stack.contributor, "PUT", {
          version: doc.version,
          parentId: parent?.id ?? null,
        });
      const cycle = await Promise.all([move(a, b), move(b, a)]);
      expect(cycle.map(({ status }) => status).sort()).toEqual([200, 400]);
      expect(cycle.find(({ status }) => status === 400)?.body.errors.parentId?.[0]).toMatch(/loop/);
      const pair = await Promise.all([get(a.id), get(b.id)]);
      expect(pair.filter(({ parentId }) => parentId === null)).toHaveLength(1);
      expect(pair.filter(({ path }) => path.length === 1)).toHaveLength(1);

      const first = await stack.create(project, "Deep tree");
      const second = await child(first, "Level two");
      const third = await child(second, "Level three");
      const fourth = await child(third, "Level four");
      const upper = await stack.create(project, "Upper");
      const higher = await stack.create(project, "Higher");
      const depth = await Promise.all([move(first, upper), move(upper, higher)]);
      expect(depth.map(({ status }) => status).sort()).toEqual([200, 400]);
      expect(depth.find(({ status }) => status === 400)?.body.errors.parentId?.[0]).toMatch(
        /five levels/,
      );
      expect((await get(fourth.id)).path.length).toBeLessThanOrEqual(4);

      const siblingRoot = await stack.create(project, "Shared parent");
      const left = await stack.create(project, "Left page");
      const right = await stack.create(project, "Right page");
      const siblings = await Promise.all([move(left, siblingRoot), move(right, siblingRoot)]);
      expect(siblings.map(({ status }) => status)).toEqual([200, 200]);
      expect(ids(await children(siblingRoot)).sort()).toEqual([left.id, right.id].sort());

      const closing = await stack.create(project, "Closing page");
      const [closed, made] = await Promise.all([
        stack.send(`${path(closing.id)}/archive`, stack.admin, "POST"),
        stack.send("/documents", stack.admin, "POST", {
          title: "Racing child",
          parentId: closing.id,
        }),
      ]);
      if (closed.status === 200) {
        expect(made.status).toBe(400);
        expect((await get(closing.id)).childCount).toBe(0);
      } else {
        expect(closed.status).toBe(409);
        expect(made.status).toBe(201);
        expect((await get(closing.id)).childCount).toBe(1);
      }
    });

    test("supports creating, listing, reparenting and archiving over MCP", async () => {
      const parent = await stack.create(initiative, "MCP parent");
      const created = await stack.tool<Saved>(
        "subspace_create_project_document",
        {
          title: "MCP child",
          content: "Check the channels.",
          parentId: parent.id,
        },
        stack.owner,
      );
      expect(created.document).toMatchObject({ parentId: parent.id, home: initiative });
      const content = await stack.tool<Page<Row>>(
        "subspace_list_documents",
        {
          parentId: parent.id,
          sort: "position",
        },
        stack.viewer,
      );
      expect(ids(content)).toEqual([created.document.id]);
      const move = await stack.tool<Saved>(
        "subspace_set_document_parent",
        {
          document: created.document.id,
          version: created.document.version,
          parentId: null,
          position: { at: "first" },
        },
        stack.contributor,
      );
      expect(move.document.parentId).toBeNull();
      expect(move.document).not.toHaveProperty("content");
      expect(await get(move.document.id)).toMatchObject({ content: "Check the channels." });
      await stack.tool(
        "subspace_set_document_parent",
        {
          document: move.document.id,
          version: move.document.version,
          parentId: parent.id,
        },
        stack.contributor,
      );
      await stack.tool("subspace_archive_document", { document: parent.id }, stack.owner, 409);
      await stack.tool(
        "subspace_archive_document",
        { document: parent.id, children: "moveUp" },
        stack.owner,
      );
      expect((await get(move.document.id)).parentId).toBeNull();
    });

    test("names only this feature's fields in a refusal", async () => {
      const refusals = await Promise.all([
        stack.call<Problem>(400, "/issues/NAV%0A1/issue-documents"),
        stack.post<Problem>("/documents/NAV%0A1/archive", undefined, stack.admin, 400),
        stack.post<Problem>(
          `${path(project.id)}/archive?children=keep`,
          undefined,
          stack.admin,
          400,
        ),
      ]);
      expect(refusals.map(({ errors }) => Object.keys(errors ?? {}))).toEqual([
        [],
        [],
        ["children"],
      ]);
    });
  });
}
