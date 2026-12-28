import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import {
  documentsStack,
  type Caller,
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

type Revision = { id: string; number: number; restoredFromRevisionNumber: number | null };
type Change = { version: number; outcome: string };
type DocumentHit = { id: string; title: string; snippet: string | null };
type SearchResults = { documents: { items: DocumentHit[]; hasMore: boolean } };

const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);
const nobody = { notified: [], notNotified: [] };
const ids = (page: { items: { id: string }[] }) => page.items.map(({ id }) => id);

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`documents on ${engine}`, () => {
    let stack: DocumentsStack;
    let initiative: Named;
    let atlas: Place;
    let nav: Place & Versioned;
    let keys = 0;

    const person = (caller: Caller, displayName: string) => ({
      userId: caller.id,
      displayName,
      username: displayName.toLowerCase(),
      isFormerMember: false,
      kind: "human",
      agent: null,
    });
    const newProject = async () => {
      const made = await stack.project(`P${++keys}`, initiative.id);
      return { kind: "project" as const, id: made.id, name: made.name, version: made.version };
    };
    const get = <T = Doc>(path: string, by?: Caller) => stack.call<T>(200, path, by);
    const refused = (status: number, path: string, body?: unknown, method = "PUT", by?: Caller) =>
      stack.call<Problem>(status, path, by, method, body);
    const projectVersion = async (id: string) =>
      (await get<{ version: number }>(`/document-references/project/${id}`)).version;

    beforeAll(async () => {
      stack = await documentsStack(engine);
      initiative = await stack.initiative("Atlas");
      atlas = { kind: "initiative", ...initiative };
    }, 30_000);
    beforeEach(async () => {
      nav = await newProject();
    });
    afterAll(() => stack?.close());

    test("searches visible published project and initiative documents", async () => {
      const by = stack.viewer;
      const hidden = {
        kind: "project" as const,
        ...(await stack.project("HID", null, stack.admin.id)),
      };
      const projectKey = `P${keys}`;
      const projectRef = `/document-references/project/${nav.id}`;
      const title = await stack.create(nav, "Über voyage %_", "Old landmark");
      // Saved before the match in the text, so only the ranking puts it first.
      const saved = await stack.put(`/documents/${title.id}`, {
        title: title.title,
        version: title.version,
        content: "Published notes",
      });
      const content = await stack.create(atlas, "Guide", "Sets out the ÜBER VOYAGE %_ ahead.");
      const secret = await stack.create(hidden, "Hidden guide", "Über voyage %_ hidden");
      await stack.post(`${projectRef}/add`, {
        version: await projectVersion(nav.id),
        documentIds: [content.id, secret.id],
      });
      await stack.post(`${projectRef}/remove`, {
        version: await projectVersion(nav.id),
        documentIds: [title.id],
      });
      const draftProject = await newProject();
      const draftDoc = await stack.create(draftProject, "Draftable");
      await stack.put(`/projects/${draftProject.id}/document-drafts/project/${draftDoc.id}`, {
        baseRevision: draftDoc.revisionNumber,
        title: "Private landmark",
        content: "Private landmark",
      });
      const archived = await stack.create(atlas, "Über voyage %_ archived");
      await stack.post(`/documents/${archived.id}/archive`);
      const issue = await stack.post<Versioned>(
        "/issues",
        { title: "Supporting issue", summary: "Supporting issue", projectId: nav.id },
        stack.admin,
        201,
      );
      await stack.post(
        `/issues/${issue.id}/documents`,
        {
          title: "Über voyage %_ issue document",
          type: "general",
          content: "Example text",
        },
        stack.admin,
        201,
      );

      const search = async (q: string, filters: Record<string, string> = {}, caller = by) =>
        (await get<SearchResults>(`/search?${new URLSearchParams({ q, ...filters })}`, caller))
          .documents;
      const hits = [
        { id: title.id, title: saved.document.title, snippet: null },
        { id: content.id, title: content.title, snippet: "Sets out the ÜBER VOYAGE %_ ahead." },
      ];
      expect(await search("  über voyage %_  ")).toEqual({ items: hits, hasMore: false });
      expect(
        await search("über voyage %_", { project: projectKey, limit: "1", types: "Documents" }),
      ).toEqual({ items: hits.slice(0, 1), hasMore: true });
      expect(await search("über voyage %_", { project: nav.id })).toEqual({
        items: hits,
        hasMore: false,
      });
      expect(await search("über voyage %_", { project: hidden.id })).toEqual({
        items: [],
        hasMore: false,
      });
      expect(await search("über voyage %_", { types: "issues" })).toEqual({
        items: [],
        hasMore: false,
      });
      expect(await search("Old landmark")).toEqual({ items: [], hasMore: false });
      expect(await search("Private landmark", {}, stack.admin)).toEqual({
        items: [],
        hasMore: false,
      });
      const list = (q: string, caller = by) =>
        get<Page<DocumentHit>>(`/documents?${new URLSearchParams({ q })}`, caller);
      expect(ids(await list("über voyage %_")).toSorted()).toEqual([title.id, content.id].sort());
      expect((await list("Old landmark")).items).toEqual([]);
      expect((await list("Private landmark", stack.admin)).items).toEqual([]);
    });

    test("returns the first literal passage with its original case and bounded context", async () => {
      const q = "épingle %_\\[?*]";
      const mark = q.toUpperCase();
      const atStart = await stack.create(nav, "Start", `${mark}\n\t  **next line**`);
      const atEnd = await stack.create(nav, "End", `Before 🙂\n\n${mark}`);
      const both = await stack.create(
        nav,
        `Both: ${mark}`,
        `discard ${"before ".repeat(9)}${mark}${" after".repeat(17)} discard ${mark}`,
      );
      await stack.create(nav, "Split across lines", mark.replace(" ", "\n"));
      await stack.create(nav, "Similar symbols", mark.replace("%_\\[?*]", "anything"));

      const expected = new Map([
        [atStart.id, `${mark} **next line**`],
        [atEnd.id, `Before 🙂 ${mark}`],
        [both.id, `…${"before ".repeat(8)}${mark}${" after".repeat(16)}…`],
      ]);
      const listQuery = new URLSearchParams({ q, homeKind: "project", homeId: nav.id });
      const list = await get<Page<DocumentHit>>(`/documents?${listQuery}`);
      const listed = await stack.tool<Page<DocumentHit>>("subspace_list_documents", {
        q,
        homeKind: "project",
        homeId: nav.id,
      });
      const searchQuery = new URLSearchParams({ q, project: nav.id, types: "documents" });
      const search = await get<SearchResults>(`/search?${searchQuery}`);

      expect(list.totalCount).toBe(3);
      for (const { items } of [list, listed, search.documents]) {
        expect(items).toHaveLength(3);
        expect(new Map(items.map(({ id, snippet }) => [id, snippet]))).toEqual(expected);
      }

      const lineBreak = "\u2028";
      const across = await stack.create(nav, "Line separator", `Across${lineBreak}lines`);
      listQuery.set("q", `across${lineBreak}lines`);
      searchQuery.set("q", `across${lineBreak}lines`);
      const acrossList = await get<Page<DocumentHit>>(`/documents?${listQuery}`);
      const acrossSearch = await get<SearchResults>(`/search?${searchQuery}`);
      for (const { items } of [acrossList, acrossSearch.documents]) {
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({ id: across.id, snippet: "Across lines" });
      }
    });

    test("answers each document route with exactly the documented fields", async () => {
      const { lead, contributor } = stack;
      const type = await stack.post<Named & Versioned>(
        "/document-types",
        { name: " Runbook " },
        stack.admin,
        201,
      );
      expect(type).toEqual({ id: uuid, name: "Runbook", isActive: true, version: 1 } as never);

      const created = await stack.post(
        "/documents",
        {
          title: "  Release plan ",
          content: "# Release plan\r\n",
          referenceContext: { target: { kind: "project", id: nav.id }, version: nav.version },
          mediaDraftId: null,
          documentTypeId: type.id,
        },
        lead,
        201,
      );
      const home = { kind: "project" as const, id: nav.id, name: nav.name };
      const documentType = { id: type.id, name: "Runbook", isActive: true };
      const first = {
        id: uuid,
        orgId: stack.organisationId,
        title: "Release plan",
        content: "# Release plan\n",
        version: 1,
        revisionNumber: 1,
        createdAt: time,
        createdBy: person(lead, "Lee"),
        lastSavedAt: time,
        lastSavedBy: person(lead, "Lee"),
        archivedAt: null,
        archivedBy: null,
        mentions: [],
        media: [],
        documentType,
        home,
        parentId: null,
        childCount: 0,
        path: [],
        subscription: { subscribed: true, explicitChoice: false },
      };
      expect(created).toEqual({
        document: first,
        outcome: "created",
        mentionOutcome: nobody,
      } as never);
      const { id } = created.document;
      const path = `/documents/${id}`;
      expect(await stack.call(200, path, lead)).toEqual(created.document as never);

      const saved = await stack.put(
        path,
        { title: "Release plan", content: "Second.", version: 1, baseRevisionNumber: 1 },
        contributor,
      );
      const { createdAt } = created.document as unknown as { createdAt: string };
      const second = {
        ...first,
        id,
        createdAt,
        content: "Second.",
        version: 2,
        revisionNumber: 2,
        lastSavedBy: person(contributor, "Cy"),
      };
      expect(saved).toEqual({
        document: second,
        outcome: "updated",
        mentionOutcome: nobody,
      } as never);

      const usedIn = {
        items: [
          {
            target: { kind: "project", id: nav.id },
            label: nav.name,
            archived: false,
            project: null,
          },
        ],
        nextCursor: null,
        totalCount: 1,
      };
      expect(await get<unknown>(`${path}/references`)).toEqual(usedIn);
      const row = {
        id,
        title: "Release plan",
        revisionNumber: 2,
        version: 2,
        lastSavedAt: saved.document.lastSavedAt,
        lastSavedBy: person(contributor, "Cy"),
        archivedAt: null,
        usedIn,
        documentType,
        home,
        parentId: null,
        childCount: 0,
      };
      expect(await get<unknown>(`/documents?homeKind=project&homeId=${nav.id}`)).toEqual({
        items: [{ ...row, snippet: null }],
        nextCursor: null,
        totalCount: 1,
      });
      const host = {
        orgId: stack.organisationId,
        target: { kind: "project", id: nav.id },
        version: nav.version + 1,
      };
      const page = { ...host, nextCursor: null, totalCount: 1 };
      expect(await get<unknown>(`/document-references/project/${nav.id}`, contributor)).toEqual({
        ...page,
        canChangeReferences: false,
        items: [row],
      });
      expect(
        await get<unknown>(
          `/document-references/project/${nav.id}/candidates?group=attached`,
          lead,
        ),
      ).toEqual({ ...page, canChangeReferences: true, items: [{ ...row, alreadyAttached: true }] });

      const revisions = await get<Page<Revision>>(`${path}/revisions`);
      const [current, oldest] = revisions.items;
      const summary = {
        id: uuid,
        number: 2,
        savedAt: saved.document.lastSavedAt,
        savedBy: person(contributor, "Cy"),
        isCurrent: true,
        restoredFromRevisionId: null,
        restoredFromRevisionNumber: null,
      };
      const oldSummary = {
        ...summary,
        number: 1,
        savedAt: created.document.lastSavedAt,
        savedBy: person(lead, "Lee"),
        isCurrent: false,
      };
      expect(revisions).toEqual({ items: [summary, oldSummary], nextCursor: null } as never);
      expect(await get<unknown>(`${path}/revisions/${oldest!.id}`)).toEqual({
        ...oldSummary,
        id: oldest!.id,
        title: "Release plan",
        content: "# Release plan\n",
        mentions: [],
        media: [],
        documentId: id,
        documentVersion: 2,
        currentRevisionNumber: 2,
        isArchived: false,
        olderRevisionId: null,
        newerRevisionId: current!.id,
      });
      const restored = await stack.post(
        `${path}/revisions/${oldest!.id}/restore`,
        { version: 2, referenceTarget: null },
        lead,
      );
      const third = { ...first, id, createdAt, version: 3, revisionNumber: 3 };
      expect(restored).toEqual({
        document: third,
        outcome: "updated",
        mentionOutcome: nobody,
      } as never);

      const moved = await stack.put(`${path}/home`, {
        home: { kind: "initiative", initiativeId: initiative.id },
        version: 3,
      });
      // A move is no edit, so whoever makes it does not follow the document.
      const subscription = { subscribed: false, explicitChoice: false };
      const inAtlas = { ...third, version: 4, home: atlas, subscription };
      expect(moved).toEqual({
        document: inAtlas,
        outcome: "updated",
        mentionOutcome: nobody,
      } as never);
      const archived = await stack.post<Doc>(`${path}/archive`);
      expect(archived).toEqual({
        ...inAtlas,
        version: 5,
        archivedAt: time,
        archivedBy: person(stack.admin, "Ada"),
      } as never);
      expect(await stack.post<Doc>(`${path}/unarchive`)).toEqual({
        ...inAtlas,
        version: 6,
      } as never);

      const link = { version: nav.version + 1, documentIds: [id] };
      const target = `/document-references/project/${nav.id}`;
      expect(await stack.post<unknown>(`${target}/add`, link, lead)).toEqual({
        ...host,
        outcome: "unchanged",
      });
      expect(await stack.post<unknown>(`${target}/remove`, link, lead)).toEqual({
        ...host,
        version: nav.version + 2,
        outcome: "updated",
      });
      const retired = { ...documentType, isActive: false, version: 2 };
      expect(
        await stack.put<unknown>(`/document-types/${type.id}`, { version: 1, isActive: false }),
      ).toEqual(retired);
      const seeded = { id: uuid, name: "Delivery Plan", isActive: true, version: 1 };
      expect(await get<unknown>("/document-types?includeRetired=true", contributor)).toEqual({
        items: [seeded, retired],
        nextCursor: null,
        canManage: false,
      });
      expect(await get<unknown>("/document-types")).toEqual({
        items: [seeded],
        nextCursor: null,
        canManage: true,
      });
    });

    test("a save moves the version, revision and saver only as far as it changed", async () => {
      const [used, other] = await Promise.all(
        ["Guide", "Note"].map((name) =>
          stack.post<Named & Versioned>("/document-types", { name }, stack.admin, 201),
        ),
      );
      const doc = await stack.create(nav, "Plan", "One\ntwo");
      const path = `/documents/${doc.id}`;
      let last = doc;
      const save = async (change: object, outcome: string, version: number, revision: number) => {
        const { title, content } = last;
        const body = { title, content, version: last.version, ...change };
        const saved = await stack.put(path, body, stack.contributor);
        expect(saved).toMatchObject({ outcome, document: { version, revisionNumber: revision } });
        const kept = revision === last.revisionNumber;
        expect(saved.document.lastSavedAt === last.lastSavedAt).toBe(kept);
        if (!kept) expect(saved.document).toMatchObject({ lastSavedBy: { displayName: "Cy" } });
        last = saved.document;
        return saved.document;
      };
      await save({}, "unchanged", 1, 1);
      await save({ title: " Plan ", content: "One\r\ntwo" }, "unchanged", 1, 1);
      expect(await save({ documentTypeId: used!.id }, "updated", 2, 1)).toMatchObject({
        documentType: { name: "Guide" },
        lastSavedBy: { displayName: "Ada" },
      });
      await Bun.sleep(5);
      await save({ title: "New plan" }, "updated", 3, 2);
      await Bun.sleep(5);
      expect(await save({ content: "", documentTypeId: other!.id }, "updated", 4, 3)).toMatchObject(
        {
          title: "New plan",
          content: "",
          documentType: { name: "Note" },
        },
      );
      await stack.put(`/document-types/${other!.id}`, { version: 1, isActive: false });
      await save({ documentTypeId: other!.id.toUpperCase() }, "unchanged", 4, 3);
      await Bun.sleep(5);
      expect(await save({ title: "Newer plan" }, "updated", 5, 4)).toMatchObject({
        documentType: { name: "Note", isActive: false },
      });
      expect(await save({ documentTypeId: null }, "updated", 6, 4)).toMatchObject({
        documentType: null,
      });
      const body = { title: last.title, content: last.content, version: last.version };
      for (const documentTypeId of [other!.id, crypto.randomUUID()]) {
        expect(await refused(400, path, { ...body, documentTypeId })).toMatchObject({
          errors: { documentTypeId: ["Choose an active document type in this organisation."] },
        });
      }
      expect(await get(path)).toEqual(last);
    });

    test("names the field that a request gets wrong", async () => {
      const doc = await stack.create(nav, "Fields");
      const path = `/documents/${doc.id}`;
      const home = { kind: "project", projectId: nav.id };
      const context = { target: { kind: "project", id: nav.id }, version: 1 };
      const good = { title: "Fields", content: "", version: 1 };
      const links = `/document-references/project/${nav.id}/add`;
      const cases: [string, string, string, unknown?][] = [
        ["title", "POST", "/documents", { home }],
        ["title", "POST", "/documents", { title: "  ", home }],
        ["title", "PUT", path, { ...good, title: "x".repeat(201) }],
        ["title", "PUT", path, { ...good, title: "two\nlines" }],
        ["content", "PUT", path, { title: "Fields", version: 1 }],
        ["content", "PUT", path, { ...good, content: "x".repeat(200_001) }],
        ["content", "POST", "/documents", { title: "NUL", content: "\0", home }],
        ["version", "PUT", path, { ...good, version: 0 }],
        ["version", "PUT", `${path}/home`, { home }],
        ["version", "POST", `${path}/revisions/${crypto.randomUUID()}/restore`, {}],
        ["version", "POST", links, { documentIds: [doc.id] }],
        ["documentTypeId", "PUT", path, { ...good, documentTypeId: "runbook" }],
        ["home", "POST", "/documents", { title: "Nowhere" }],
        ["home", "POST", "/documents", { title: "Bad", home: { kind: "issue", id: nav.id } }],
        [
          "home",
          "PUT",
          `${path}/home`,
          { home: { kind: "initiative", projectId: nav.id }, version: 1 },
        ],
        ["referenceContext", "POST", "/documents", { title: "Bad", referenceContext: null }],
        [
          "referenceContext",
          "POST",
          "/documents",
          { title: "Bad", home, referenceContext: { ...context, version: undefined } },
        ],
        ["documentIds", "POST", links, { version: 1, documentIds: [] }],
        ["documentIds", "POST", links, { version: 1, documentIds: [doc.id, doc.id.toUpperCase()] }],
        ["q", "GET", "/documents?q=%20"],
        ["updatedBy", "GET", "/documents?updatedBy=ada"],
        ["sort", "GET", "/documents?sort=created"],
        ["direction", "GET", "/documents?direction=up"],
        ["homeKind", "GET", `/documents?homeKind=issue&homeId=${nav.id}`],
        ["homeId", "GET", "/documents?homeKind=project"],
        ["homeId", "GET", `/documents?homeId=${nav.id}`],
      ];
      for (const [field, method, target, body] of cases) {
        const problem = await refused(400, target, body, method);
        expect(problem.detail, `${method} ${target}`).toBe(
          "One or more validation errors occurred. Correct the listed fields.",
        );
        expect(Object.keys(problem.errors), `${method} ${target}`).toEqual([field]);
      }
      const unnamed: [string, string, unknown?][] = [
        ["PUT", path, { title: "Neither version", content: "" }],
        ["GET", `${path}/revisions/first`],
        ["GET", "/documents?limit=201"],
        ["GET", `/document-references/project/${nav.id}?query=${"x".repeat(201)}`],
      ];
      for (const [method, target, body] of unnamed)
        expect(await refused(400, target, body, method)).toMatchObject({
          detail: "The request contains invalid fields.",
          errors: {},
        });
      expect(
        await refused(400, path, { baseRevision: 1, title: "An issue document's edit" }, "PUT"),
      ).toMatchObject({
        detail: "This is a project or initiative document. Save it with its version.",
        errors: {},
      });
      expect(
        await refused(400, `/document-references/task/${nav.id}`, undefined, "GET"),
      ).toMatchObject({
        detail: "Target kind must be project or issue.",
        errors: {},
      });
      expect(await get(path)).toEqual(doc);
    });

    test("filters, searches, sorts and pages the list in the database", async () => {
      const other = await newProject();
      const titles = ["beta 100%", "Alpha", "gamma", "alpha", "Delta_x"];
      const docs: Doc[] = [];
      for (const title of titles) {
        docs.push(await stack.create(nav, title, `Text of ${title}`));
        await Bun.sleep(3);
      }
      const [beta, alpha, gamma, alpha2, delta] = docs.map(({ id }) => id) as [
        string,
        string,
        string,
        string,
        string,
      ];
      await stack.create(other, "Elsewhere", "alpha");
      const gammaDoc = await stack.put(
        `/documents/${gamma}`,
        { title: "gamma", content: "Nothing here", version: 1 },
        stack.contributor,
      );
      expect(gammaDoc.document.version).toBe(2);
      const base = `/documents?homeKind=project&homeId=${nav.id}`;
      const list = (query = "", by?: Caller) => get<Page<Row>>(`${base}${query}`, by);

      expect(ids(await list())).toEqual([gamma, delta, alpha2, alpha, beta]);
      expect(ids(await list("&direction=asc"))).toEqual([beta, alpha, alpha2, delta, gamma]);
      const alphas = [alpha, alpha2].sort();
      expect(ids(await list("&sort=title"))).toEqual([...alphas, beta, delta, gamma]);
      expect(ids(await list("&sort=title&direction=desc"))).toEqual([
        gamma,
        delta,
        beta,
        ...alphas.toReversed(),
      ]);
      const linked = `/document-references/project/${nav.id}`;
      expect(ids(await get<Page<Row>>(linked))).toEqual([gamma, delta, alpha2, alpha, beta]);
      const byTitle = await get<Page<Row>>(`${linked}?sort=title&limit=3`);
      const rest = `cursor=${encodeURIComponent(byTitle.nextCursor!)}`;
      expect(ids(byTitle)).toEqual([...alphas, beta]);
      expect(ids(await get<Page<Row>>(`${linked}?sort=title&${rest}`))).toEqual([delta, gamma]);
      await refused(400, `${linked}?${rest}`, undefined, "GET");
      expect(
        ids(await get<Page<Row>>(`${linked}/candidates?group=attached&sort=title&direction=desc`)),
      ).toEqual([gamma, delta, beta, ...alphas.toReversed()]);
      expect(ids(await list("&q=ALPHA"))).toEqual([alpha2, alpha]);
      expect(ids(await list("&q=100%25"))).toEqual([beta]);
      expect(ids(await list("&q=a_x"))).toEqual([delta]);
      expect(ids(await list("&q=nothing%20HERE"))).toEqual([gamma]);
      expect(ids(await list("&q=text%20of%20gamma"))).toEqual([]);
      expect(ids(await list(`&updatedBy=${stack.contributor.id.toUpperCase()}`))).toEqual([gamma]);
      expect((await get<Page<Row>>("/documents?q=alpha")).totalCount).toBe(3);

      await stack.post(`/documents/${beta}/archive`);
      expect(await list("&q=beta")).toEqual({ items: [], nextCursor: null, totalCount: 0 });
      expect((await list("&q=beta&includeArchived=true")).items[0]).toMatchObject({
        id: beta,
        archivedAt: time,
      });

      for (const query of ["", "&sort=title", "&sort=title&direction=desc", "&direction=asc"]) {
        const whole = await list(`${query}&includeArchived=true`);
        const seen: string[] = [];
        let cursor: string | null = null;
        do {
          const next: string = cursor ? `&cursor=${encodeURIComponent(cursor)}` : "";
          const page: Page<Row> = await list(`${query}&includeArchived=true&limit=2${next}`);
          expect(page.totalCount).toBe(5);
          seen.push(...ids(page));
          cursor = page.nextCursor;
        } while (cursor);
        expect(seen).toEqual(ids(whole));
      }
      const { nextCursor } = await list("&limit=1");
      for (const query of [
        "&sort=title",
        "&direction=asc",
        "&q=alpha",
        "&includeArchived=true",
        `&updatedBy=${stack.lead.id}`,
      ])
        expect(
          await refused(400, `${base}${query}&cursor=${nextCursor}`, undefined, "GET"),
        ).toMatchObject({ detail: "The cursor is invalid for these filters." });
      await refused(400, `/documents?cursor=${nextCursor}`, undefined, "GET");
    });

    test("pages and restores revisions", async () => {
      const doc = await stack.create(nav, "First", "One");
      const path = `/documents/${doc.id}`;
      for (const version of [1, 2, 3])
        await stack.put(path, { title: `Save ${version}`, content: "Same", version });
      const first = await get<Page<Revision>>(`${path}/revisions?limit=3`);
      expect(first.items.map(({ number }) => number)).toEqual([4, 3, 2]);
      const next = `/revisions?limit=3&cursor=${first.nextCursor}`;
      const last = await get<Page<Revision>>(`${path}${next}`);
      expect(last).toMatchObject({ items: [{ number: 1 }], nextCursor: null });
      const [, , second] = first.items;
      const [oldest] = last.items;
      expect(await get(`${path}/revisions/2`)).toEqual(
        await get(`${path}/revisions/${second!.id}`),
      );
      await refused(404, `${path}/revisions/5`, undefined, "GET");
      expect(await get(`${path}/revisions/${second!.id}`)).toMatchObject({
        olderRevisionId: oldest!.id,
        newerRevisionId: first.items[1]!.id,
      });

      const restore = (id: string, version: number, status = 200) =>
        stack.post<Saved & Problem>(
          `${path}/revisions/${id}/restore`,
          { version },
          stack.contributor,
          status,
        );
      expect((await restore(oldest!.id, 4)).document).toMatchObject({
        title: "First",
        content: "One",
        version: 5,
        revisionNumber: 5,
        lastSavedBy: { displayName: "Cy" },
      });
      const [current] = (await get<Page<Revision>>(`${path}/revisions`)).items;
      expect(current).toMatchObject({
        number: 5,
        isCurrent: true,
        restoredFromRevisionId: oldest!.id,
        restoredFromRevisionNumber: 1,
      });
      // The restored text is the current text, so this restores what is already shown.
      expect(await restore(oldest!.id, 5)).toMatchObject({
        outcome: "updated",
        document: { version: 6, revisionNumber: 6 },
      });

      const other = await stack.create(nav, "Other");
      const [foreign] = (await get<Page<Revision>>(`/documents/${other.id}/revisions`)).items;
      await refused(400, `/documents/${other.id}${next}`, undefined, "GET");
      expect(
        await refused(404, `${path}/revisions/${foreign!.id}`, undefined, "GET"),
      ).toMatchObject({ detail: "Document revision not found." });
      expect((await restore(foreign!.id, 6, 404)).detail).toBe("Document revision not found.");
      const { id } = (await get<Page<Revision>>(`${path}/revisions`)).items[0]!;
      expect((await restore(id, 6, 400)).detail).toBe("This is already the current revision.");
    });

    test("lists the first three uses and continues them on the references route", async () => {
      const doc = await stack.create(nav, "Shared");
      const hosts: Place[] = [nav];
      for (let index = 0; index < 4; index += 1) hosts.push(await newProject());
      for (const host of hosts.slice(1))
        await stack.post(`/document-references/project/${host.id}/add`, {
          version: 1,
          documentIds: [doc.id],
        });
      await stack.post(`/projects/${hosts[4]!.id}/archive`, {});
      const inOrder = hosts.toSorted((a, b) => (a.id < b.id ? -1 : 1));
      const [row] = (await get<Page<Row>>("/documents?q=shared")).items;
      const labels = (page: Page<{ label: string }>) => page.items.map(({ label }) => label);
      expect(row!.usedIn.totalCount).toBe(5);
      expect(labels(row!.usedIn)).toEqual(inOrder.slice(0, 3).map(({ name }) => name));
      const rest = await get<Row["usedIn"]>(
        `/documents/${doc.id}/references?cursor=${row!.usedIn.nextCursor}`,
      );
      expect(labels(rest)).toEqual(inOrder.slice(3).map(({ name }) => name));
      expect(rest).toMatchObject({ nextCursor: null, totalCount: 5 });
      const whole = await get<Page<{ target: { id: string }; archived: boolean }>>(
        `/documents/${doc.id}/references`,
      );
      expect(whole.items.filter(({ archived }) => archived)).toMatchObject([
        { target: { id: hosts[4]!.id } },
      ]);
      const other = await stack.create(nav, "Unshared");
      await refused(
        400,
        `/documents/${other.id}/references?cursor=${row!.usedIn.nextCursor}`,
        undefined,
        "GET",
      );
    });

    test("links and unlinks documents, raising the project's version once", async () => {
      const [one, two] = [await stack.create(atlas, "One"), await stack.create(atlas, "Two")];
      const target = `/document-references/project/${nav.id}`;
      const change = (action: "add" | "remove", version: number, documentIds: string[]) =>
        stack.post<Change>(`${target}/${action}`, { version, documentIds }, stack.lead);
      const candidates = async (group: string) =>
        (await get<Page<Doc>>(`${target}/candidates?query=o&limit=200${group}`, stack.lead)).items;
      const both = [one.id, two.id];
      expect(await change("add", 1, both)).toMatchObject({ version: 2, outcome: "updated" });
      expect(await change("add", 2, [one.id])).toMatchObject({ version: 2, outcome: "unchanged" });
      expect(await get(`/documents/${one.id}`)).toEqual(one);
      const page = await get<Page<Row>>(`${target}?limit=1`);
      expect(page).toMatchObject({ version: 2, totalCount: 2, items: [{ id: two.id }] });
      expect(await get(`${target}?limit=1&cursor=${page.nextCursor}`)).toMatchObject({
        items: [{ id: one.id }],
        nextCursor: null,
      });
      expect(await get(`${target}?query=%20TWO%20`)).toMatchObject({ items: [{ id: two.id }] });
      expect(await get(`/document-references/project/P${keys}`)).toMatchObject({
        target: { id: nav.id },
      });

      await stack.post(`/documents/${two.id}/archive`);
      expect(ids(await get<Page<Row>>(target))).toEqual([two.id, one.id]);
      expect((await candidates("&group=attached")).map(({ id }) => id)).toEqual([one.id]);
      expect((await candidates("&group=available")).map(({ id }) => id)).not.toContain(one.id);
      expect((await candidates("")).find(({ id }) => id === one.id)).toMatchObject({
        alreadyAttached: true,
      } as never);
      expect(await change("remove", 2, both)).toMatchObject({ version: 3, outcome: "updated" });
      expect(await change("remove", 3, both)).toMatchObject({ version: 3, outcome: "unchanged" });
      const add = (documentIds: string[], status: number, version = 3) =>
        refused(status, `${target}/add`, { version, documentIds }, "POST");
      expect((await add(both, 400)).errors).toHaveProperty("documentIds");
      expect(await add([one.id, crypto.randomUUID()], 404)).toMatchObject({
        detail: "A document was not found.",
      });
      expect(await add([crypto.randomUUID()], 409, 2)).toMatchObject({
        detail: "The project version is stale.",
        currentVersion: 3,
      });
      expect((await get<Page<Row>>(target)).totalCount).toBe(0);
    });

    test("searches a project's linked documents by title or text, wherever their home is", async () => {
      const project = await newProject();
      const [title, text] = [
        await stack.create(project, "Two lanes"),
        await stack.create(atlas, "Three", "What it says about TWO others."),
      ];
      await stack.create(atlas, "Two, not linked");
      const target = `/document-references/project/${project.id}`;
      const { version } = await get<Change>(target);
      await stack.post(`${target}/add`, { version, documentIds: [title.id, text.id] }, stack.lead);
      const found = async (path: string, by?: Caller) => ids(await get<Page<Row>>(path, by));
      expect(await found(`${target}?sort=title&q=%20two%20`)).toEqual([text.id, title.id]);
      expect(await found(`${target}?sort=title&q=two&query=lanes`)).toEqual([text.id, title.id]);
      expect(await found(`${target}?query=two`)).toEqual([title.id]);
      expect(await found(`${target}/candidates?group=attached&q=others`, stack.lead)).toEqual([
        text.id,
      ]);
    });

    test("creates in a home and moves between homes, keeping links", async () => {
      const second = await newProject();
      const inAtlas = await stack.create(atlas, "Charter");
      expect(inAtlas).toMatchObject({ home: atlas, version: 1 });
      expect(await get(`/documents/${inAtlas.id}/references`)).toMatchObject({ totalCount: 0 });

      const context = { target: { kind: "project", id: second.id.toUpperCase() }, version: 1 };
      const { document: both } = await stack.post(
        "/documents",
        {
          title: "Both",
          content: null,
          referenceContext: context,
          home: { kind: "project", projectId: nav.id },
        },
        stack.admin,
        201,
      );
      expect(both).toMatchObject({ content: "", home: { id: nav.id } });
      const linked = async (id: string) =>
        (await get<Row["usedIn"]>(`/documents/${id}/references`)).items
          .map(({ target }) => target.id)
          .sort();
      expect(await linked(both.id)).toEqual([nav.id, second.id].sort());
      expect([await projectVersion(nav.id), await projectVersion(second.id)]).toEqual([2, 2]);

      // An older API version goes by the source projects, so they have to move with the home.
      const stored = async (id: string) =>
        (
          await stack.run(`select home_project_id as project, home_initiative_id as initiative,
            cast(source_project_ids as text) as sources from project_documents where id = '${id}'`)
        )[0]!;
      const move = (id: string, home: object, version: number) =>
        stack.put(`/documents/${id}/home`, { home, version });
      const toSecond = { kind: "project", projectId: second.id };
      const same = await move(inAtlas.id, { kind: "initiative", initiativeId: atlas.id }, 1);
      expect(same).toMatchObject({ outcome: "unchanged", document: { version: 1 } });
      const moved = await move(inAtlas.id, toSecond, 1);
      expect(moved.document).toEqual({
        ...inAtlas,
        version: 2,
        home: { kind: "project", id: second.id, name: second.name },
      });
      expect(await linked(inAtlas.id)).toEqual([second.id]);
      expect(await projectVersion(second.id)).toBe(3);
      await stack.post(`/documents/${both.id}/archive`);
      expect(await move(both.id, toSecond, 2)).toMatchObject({
        outcome: "updated",
        document: { version: 3, archivedAt: time, home: { id: second.id } },
      });
      expect(await linked(both.id)).toEqual([nav.id, second.id].sort());
      expect(await projectVersion(second.id)).toBe(3);
      expect((await get<Page<Revision>>(`/documents/${both.id}/revisions`)).items).toHaveLength(1);
      expect(await stored(both.id)).toMatchObject({ project: second.id, initiative: null });
      expect((await stored(both.id)).sources).toMatch(new RegExp(`^\\W+${second.id}\\W+$`));
      await move(both.id, { kind: "initiative", initiativeId: atlas.id }, 3);
      expect(await stored(both.id)).toMatchObject({ project: null, initiative: atlas.id });
      expect((await stored(both.id)).sources).toMatch(/^\W+$/);
    });

    test("an old project route and a new one change the same document", async () => {
      const old = `/projects/${nav.id}/documents`;
      const made = await stack.post<Doc>(
        old,
        { version: 1, title: "Old", content: "a\r\nb" },
        stack.lead,
        201,
      );
      const path = `/documents/${made.id}`;
      expect(await get(path)).toMatchObject({
        title: "Old",
        content: "a\r\nb",
        home: { id: nav.id },
      });
      const same = await stack.put(path, { title: "Old", content: "a\nb", version: 1 });
      expect(same).toMatchObject({ outcome: "unchanged", document: { content: "a\r\nb" } });
      await stack.put(path, { title: "New", content: "c", version: 1 }, stack.contributor);
      expect(await get(`${old}/${made.id}`)).toEqual({
        id: made.id,
        title: "New",
        version: 2,
        revisionNumber: 2,
        archivedAt: null,
        documentType: null,
        content: "c",
      } as never);
      const draft = `/projects/P${keys}/document-drafts/project/${made.id}`;
      const written = await stack.put<{ draft: { token: string } }>(draft, {
        baseRevision: 2,
        title: "Drafted",
        content: "d",
      });
      await stack.post(`${draft}/publish`, { token: written.draft.token });
      expect(await get(path)).toMatchObject({ title: "Drafted", version: 3, revisionNumber: 3 });
    });

    test("one of two changes made from the same version wins", async () => {
      const race = async (
        change: (doc: Doc, path: string) => Promise<(() => Promise<{ status: number }>)[]>,
      ) => {
        const doc = await stack.create(nav, "Race", "Start");
        const path = `/documents/${doc.id}`;
        await stack.put(path, { title: "Race", content: "Second", version: 1 });
        const results = await Promise.all((await change(doc, path)).map((send) => send()));
        expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(await get(path)).toMatchObject({ version: 3 });
      };
      const save = (path: string, content: string) => () =>
        stack.send(path, stack.contributor, "PUT", { title: "Race", content, version: 2 });

      await race(async (_doc, path) => [save(path, "Mine"), save(path, "Theirs")]);
      await race(async (doc, path) => {
        const draft = `/projects/${nav.id}/document-drafts/project/${doc.id}`;
        const { token } = (
          await stack.put<{ draft: { token: string } }>(draft, {
            baseRevision: 2,
            title: "Race",
            content: "Draft",
          })
        ).draft;
        return [
          save(path, "Saved"),
          () => stack.send(`${draft}/publish`, stack.admin, "POST", { token }),
        ];
      });
      await race(async (_doc, path) => {
        const { items } = await get<Page<Revision>>(`${path}/revisions`);
        const restore = `${path}/revisions/${items[1]!.id}/restore`;
        return [save(path, "Saved"), () => stack.send(restore, stack.lead, "POST", { version: 2 })];
      });
      await race(async (_doc, path) => {
        const home = { kind: "initiative", initiativeId: atlas.id };
        return [
          save(path, "Saved"),
          () => stack.send(`${path}/home`, stack.admin, "PUT", { home, version: 2 }),
        ];
      });
    });

    test("an issue document answers its shared paths as it did", async () => {
      const issue = await stack.post<Versioned>(
        "/issues",
        { projectId: nav.id, title: "Plan", summary: "Has a document" },
        stack.admin,
        201,
      );
      const made = await stack.post<Versioned & { reference: string }>(
        `/issues/${issue.id}/documents`,
        { type: "spec", title: "Spec", content: "One" },
        stack.admin,
        201,
      );
      expect(Object.keys(made).sort()).toEqual(
        [
          "id",
          "issueId",
          "reference",
          "type",
          "subtype",
          "documentTypeId",
          "title",
          "revision",
          "authorUserId",
          "author",
          "createdAt",
          "updatedAt",
          "archived",
          "archivedAt",
          "content",
        ].sort(),
      );
      const generic = { detail: "The request contains invalid fields.", errors: {} };
      for (const name of [made.id, made.reference]) {
        const path = `/documents/${name}`;
        expect(await get<unknown>(path)).toEqual(made);
        const save = { title: "Spec", content: "Two", version: 1 };
        expect(await refused(400, path, save)).toMatchObject({
          detail: "This is an issue document. Save it with baseRevision.",
          errors: {},
        });
        const revision = `${path}/revisions/${crypto.randomUUID()}`;
        expect(await refused(400, revision, undefined, "GET")).toMatchObject(generic);
        const home = { home: { kind: "project", projectId: nav.id }, version: 1 };
        for (const [method, target, body] of [
          ["POST", `${revision}/restore`, { version: 1 }],
          ["GET", `${path}/references`],
          ["PUT", `${path}/home`, home],
        ] as const)
          expect(await refused(404, target, body, method)).toMatchObject({
            detail: "Document not found.",
          });
      }
      const path = `/documents/${made.reference}`;
      expect(await stack.put<unknown>(path, { baseRevision: 1, content: "Two" })).toMatchObject({
        reference: made.reference,
        revision: 2,
        content: "Two",
      });
      expect(await stack.post<unknown>(`${path}/archive`)).toMatchObject({ archived: true });
      expect(await stack.post<unknown>(`${path}/unarchive`)).toMatchObject({ archived: false });
      expect(await get<unknown>(`${path}/revisions?limit=200`)).toMatchObject({
        items: [{ number: 2, note: null }, { number: 1 }],
      });
      expect(await get<unknown>(`${path}/revisions/1`)).toMatchObject({
        number: 1,
        content: "One",
      });
      expect(ids(await get<Page<Row>>("/documents?q=spec"))).not.toContain(made.id);

      const core = await stack.create(nav, "Core");
      for (const route of ["review-status", "revisions/1/human-approval-status"])
        await refused(404, `/documents/${core.id}/${route}`, undefined, "GET");
      const missing = `/documents/${crypto.randomUUID()}`;
      const edit = { title: "Gone", content: "", version: 1 };
      for (const [method, target, body] of [
        ["GET", missing],
        ["PUT", missing, edit],
        ["POST", `${missing}/archive`],
        ["GET", `${missing}/revisions`],
        ["GET", "/documents/NAV-DOC-999"],
      ] as const)
        expect(await refused(404, target, body, method)).toMatchObject({
          detail: "Document not found.",
        });
    });
  });
}
