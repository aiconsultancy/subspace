import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
  type Versioned,
} from "./documents-stack";
import { testDatabase } from "./entra-stack";

type Send = readonly [method: string, path: string, body?: unknown];
type Refusal = readonly [status: number, detail: string];

const contributor = {
  project: [403, "Contributing to this project requires Contributor access."],
  initiative: [403, "Contributing to this initiative requires Contributor access."],
} as const;
const manager = {
  project: [403, "Project documents require the project lead or an organisation admin."],
  initiative: [403, "Initiative documents require the initiative owner or an organisation admin."],
} as const;
const missing = [404, "Document not found."] as const;
/** The caller's own part of a document that somebody else made. */
const notFollowed = { subscription: { subscribed: false, explicitChoice: false } };
const stale = [409, "The document version is stale."] as const;
const documentArchived = [409, "Unarchive the document before editing."] as const;
const archivedHome = {
  project: [409, "Unarchive the project before changing documents."],
  initiative: [409, "Unarchive the initiative branch before editing."],
} as const;

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document access on ${engine}`, () => {
    let stack: DocumentsStack;
    let initiative: Named;
    let atlas: Place;
    let nav: Place;
    /** An initiative and project that only `admin` can read. */
    let secret: { initiative: Place; project: Place };
    let keys = 0;

    const newProject = async (initiativeId: string, leadId?: string): Promise<Place> => {
      const { id, name } = await stack.project(`A${++keys}`, initiativeId, leadId);
      return { kind: "project", id, name };
    };
    const naming = ({ kind, id }: Place) =>
      kind === "project" ? { kind, projectId: id } : { kind, initiativeId: id };
    const refuse = async (
      by: Caller,
      [method, path, body]: Send,
      [status, detail]: Refusal,
      currentVersion: number | null = null,
    ) => {
      const problem = await stack.call<Problem>(status, path, by, method, body);
      const answer = [problem.status, problem.detail, problem.currentVersion ?? null];
      expect(answer, `${method} ${path}`).toEqual([status, detail, currentVersion]);
    };
    const revisionOf = async (id: string) =>
      (
        await stack.call<Page<{ id: string }>>(200, `/documents/${id}/revisions?limit=200`)
      ).items.at(-1)!.id;
    const version = async (id: string) =>
      (await stack.call<Versioned>(200, `/document-references/project/${id}`)).version;
    const setArchived = async ({ kind, id }: Place, archived: boolean) => {
      const path = `/${kind}s/${id}`;
      const row = await stack.call<Versioned>(200, path);
      await stack.post(`${path}/${archived ? "archive" : "unarchive"}`, { version: row.version });
    };

    beforeAll(async () => {
      stack = await documentsStack(engine);
      initiative = await stack.initiative("Atlas");
      atlas = { kind: "initiative", ...initiative };
      nav = await newProject(initiative.id);
      const { id } = await stack.post<Versioned>(
        "/initiatives",
        { name: "Hidden", ownerId: stack.admin.id },
        stack.admin,
        201,
      );
      secret = {
        initiative: { kind: "initiative", id, name: "Hidden" },
        project: await newProject(id, stack.admin.id),
      };
    }, 30_000);
    afterAll(() => stack?.close());

    test("lets each person do what their access to the home allows", async () => {
      const { admin, lead, owner, viewer, waiting } = stack;
      const editor = stack.contributor;
      for (const home of [nav, atlas]) {
        const manages = home.kind === "project" ? lead : owner;
        const doc = await stack.create(home, `Rights in ${home.name}`, "One");
        const path = `/documents/${doc.id}`;
        const old = await revisionOf(doc.id);
        const current = async () => (await stack.call<Doc>(200, path)).version;
        const requests = async (): Promise<Record<string, Send>> => ({
          save: [
            "PUT",
            path,
            { title: doc.title, content: crypto.randomUUID(), version: await current() },
          ],
          restore: ["POST", `${path}/revisions/${old}/restore`, { version: await current() }],
          move: ["PUT", `${path}/home`, { home: naming(home), version: await current() }],
          archive: ["POST", `${path}/archive`],
          unarchive: ["POST", `${path}/unarchive`],
          create: ["POST", "/documents", { title: "Another", home: naming(home) }],
        });
        for (const by of [viewer, editor, manages, admin]) {
          await stack.call(200, path, by);
          for (const name of ["save", "restore", "move", "archive", "unarchive", "create"]) {
            const [method, target, body] = (await requests())[name]!;
            const edits = name === "save" || name === "restore";
            if (by === viewer) await refuse(by, [method, target, body], contributor[home.kind]);
            else if (by === editor && !edits)
              await refuse(by, [method, target, body], manager[home.kind]);
            else await stack.call(name === "create" ? 201 : 200, target, by, method, body);
          }
        }
        for (const [name, send] of Object.entries(await requests()))
          if (name !== "create") await refuse(waiting, send, missing);
      }
    });

    test("takes links and candidates only from someone who manages the project", async () => {
      const doc = await stack.create(atlas, "Linkable");
      const host = await newProject(initiative.id);
      const path = `/document-references/project/${host.id}`;
      const add = { version: 1, documentIds: [doc.id] };
      for (const [by, refusal] of [
        [stack.viewer, contributor.project],
        [stack.contributor, manager.project],
        [stack.owner, manager.project],
      ] as const) {
        expect(await stack.call(200, path, by)).toMatchObject({ canChangeReferences: false });
        await refuse(by, ["GET", `${path}/candidates`], refusal);
        await refuse(by, ["POST", `${path}/add`, add], refusal);
        await refuse(by, ["POST", `${path}/remove`, add], refusal);
      }
      expect(await stack.call(200, path, stack.lead)).toMatchObject({ canChangeReferences: true });
      await stack.call(200, `${path}/candidates`, stack.lead);
      await refuse(stack.waiting, ["GET", path], [404, "Project not found."]);

      const hidden = await stack.create(secret.project, "Hidden from the lead");
      const both = { version: 1, documentIds: [doc.id, hidden.id] };
      await refuse(stack.lead, ["POST", `${path}/add`, both], [404, "A document was not found."]);
      expect(await version(host.id)).toBe(1);
      const named = { target: { kind: "project", id: host.id }, version: 1 };
      const both2 = { title: "Both", home: naming(atlas), referenceContext: named };
      await refuse(stack.lead, ["POST", "/documents", both2], manager.initiative);
      await refuse(stack.owner, ["POST", "/documents", both2], manager.project);
      await stack.call(201, "/documents", stack.admin, "POST", both2);
    });

    test("refuses in the documented order", async () => {
      for (const kind of ["project", "initiative"] as const) {
        const own = await stack.initiative(`Order ${kind}`);
        const home: Place = kind === "project" ? await newProject(own.id) : { kind, ...own };
        const manages = kind === "project" ? stack.lead : stack.owner;
        const doc = await stack.create(home, "Order");
        const path = `/documents/${doc.id}`;
        const revision = await revisionOf(doc.id);
        const edits = (version: number): Send[] => [
          [
            "PUT",
            path,
            { title: "Order", content: "", version, documentTypeId: crypto.randomUUID() },
          ],
          ["POST", `${path}/revisions/${crypto.randomUUID()}/restore`, { version }],
          ["POST", `${path}/revisions/${revision}/restore`, { version }],
        ];
        const move = (version: number, to = home): Send => [
          "PUT",
          `${path}/home`,
          { home: naming(to), version },
        ];
        await stack.post(`${path}/archive`);
        await setArchived(home, true);
        await stack.call(200, path, stack.viewer);
        await stack.call(200, `${path}/revisions`, stack.viewer);
        for (const send of edits(1)) {
          await refuse(stack.waiting, send, missing);
          await refuse(stack.viewer, send, contributor[kind]);
          await refuse(stack.contributor, send, archivedHome[kind]);
        }
        const managed: Send[] = [
          move(1),
          ["POST", `${path}/archive`],
          ["POST", `${path}/unarchive`],
          ["POST", "/documents", { title: "Late", home: naming(home) }],
        ];
        for (const send of managed) {
          await refuse(stack.viewer, send, contributor[kind]);
          await refuse(stack.contributor, send, manager[kind]);
          await refuse(manages, send, archivedHome[kind]);
          await refuse(stack.admin, send, archivedHome[kind]);
        }
        await setArchived(home, false);
        for (const send of edits(1)) await refuse(stack.contributor, send, stale, 2);
        for (const send of edits(2)) await refuse(stack.contributor, send, documentArchived);
        await refuse(manages, move(1), stale, 2);
        await stack.post(`${path}/unarchive`, undefined, manages);
        const [save, unknown, sameRevision] = edits(3) as [Send, Send, Send];
        expect(
          await stack.call<Problem>(400, save[1], stack.contributor, save[0], save[2]),
        ).toMatchObject({ errors: { documentTypeId: [expect.any(String)] } });
        await refuse(stack.contributor, unknown, [404, "Document revision not found."]);
        await refuse(stack.contributor, sameRevision, [
          400,
          "This is already the current revision.",
        ]);
      }
    });

    test("checks both homes of a move", async () => {
      const { admin, lead, owner } = stack;
      const doc = await stack.create(nav, "Mover");
      const move = (to: Place, version = 9): Send => [
        "PUT",
        `/documents/${doc.id}/home`,
        { home: naming(to), version },
      ];
      const notLed = await newProject(initiative.id, admin.id);
      await refuse(owner, move(atlas), manager.project);
      await refuse(owner, move(secret.project), manager.project);
      await refuse(lead, move(atlas), manager.initiative);
      await refuse(lead, move(notLed), manager.project);
      await refuse(lead, move(secret.project), [404, "Project not found."]);
      await refuse(lead, move(secret.initiative), [404, "Initiative not found."]);
      await refuse(admin, move({ ...nav, id: crypto.randomUUID() }), [404, "Project not found."]);
      await setArchived(nav, true);
      await refuse(lead, move(notLed), manager.project);
      await refuse(lead, move(await newProject(initiative.id)), archivedHome.project);
      await setArchived(nav, false);
      await refuse(admin, move(atlas), stale, 1);

      await stack.call(200, `/documents/${doc.id}`, stack.viewer);
      await stack.call(200, move(secret.project)[1], admin, "PUT", move(secret.project, 1)[2]);
      await refuse(stack.viewer, ["GET", `/documents/${doc.id}`], missing);
      await refuse(lead, move(nav), missing);
    });

    test("shows no trace of a document or project that the caller can't open", async () => {
      const shared = await stack.create(nav, "Tracer shared");
      const hidden = await stack.create(secret.project, "Tracer hidden");
      const hiddenToo = await stack.create(secret.initiative, "Tracer hidden too");
      for (const [host, id] of [
        [secret.project, shared.id],
        [nav, hidden.id],
        [nav, hiddenToo.id],
      ] as const)
        await stack.post(`/document-references/project/${host.id}/add`, {
          version: await version(host.id),
          documentIds: [id],
        });

      const { admin, lead } = stack;
      const list = (by: Caller, query = "") =>
        stack.call<Page<Row>>(200, `/documents?q=tracer${query}`, by);
      expect((await list(admin)).totalCount).toBe(3);
      const seen = await list(lead, "&limit=1");
      expect(seen).toMatchObject({ totalCount: 1, nextCursor: null, items: [{ id: shared.id }] });
      expect(seen.items[0]!.usedIn).toEqual({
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
      } as never);
      const uses = `/documents/${shared.id}/references?limit=1`;
      expect(await stack.call(200, uses, lead)).toMatchObject({ totalCount: 1, nextCursor: null });
      expect(await stack.call(200, uses, admin)).toMatchObject({ totalCount: 2 });
      const references = `/document-references/project/${nav.id}?query=tracer`;
      expect(await stack.call(200, references, lead)).toMatchObject({
        totalCount: 1,
        items: [{ id: shared.id }],
      });
      expect(await stack.call(200, references, admin)).toMatchObject({ totalCount: 3 });
      for (const home of [secret.project, secret.initiative])
        expect(await list(lead, `&homeKind=${home.kind}&homeId=${home.id}`)).toEqual({
          items: [],
          nextCursor: null,
          totalCount: 0,
        });

      const path = `/documents/${hidden.id}`;
      const revision = `${path}/revisions/${await revisionOf(hidden.id)}`;
      const requests: Send[] = [
        ["GET", path],
        ["PUT", path, { title: "Tracer", content: "", version: 1 }],
        ["POST", `${path}/archive`],
        ["POST", `${path}/unarchive`],
        ["GET", `${path}/revisions`],
        ["GET", revision],
        ["POST", `${revision}/restore`, { version: 1 }],
        ["PUT", `${path}/home`, { home: naming(nav), version: 1 }],
        ["GET", `${path}/references`],
      ];
      for (const [method, target, body] of requests) {
        await refuse(lead, [method, target, body], missing);
        const nowhere = target.replace(hidden.id, crypto.randomUUID());
        expect((await stack.send(target, lead, method, body)).body).toEqual(
          (await stack.send(nowhere, lead, method, body)).body,
        );
      }
    });

    test("asks a person without any initiative to wait", async () => {
      const waiting = [403, "You are waiting for initiative access."] as const;
      await refuse(stack.waiting, ["GET", "/documents"], waiting);
      await refuse(stack.waiting, ["GET", "/document-types"], waiting);
      const create = { title: "Early", home: naming(nav) };
      await refuse(stack.waiting, ["POST", "/documents", create], [404, "Project not found."]);
      const types = [403, "Document types require an organisation admin."] as const;
      await refuse(stack.owner, ["POST", "/document-types", { name: "Mine" }], types);
    });

    test("gives an agent the documents of its initiatives and no administration", async () => {
      const agent = await stack.captain("alpha");
      await refuse(agent, ["GET", "/documents"], [403, "You are waiting for initiative access."]);
      await stack.grant("initiatives", initiative.id, agent, "contributor");
      const doc = await stack.create(nav, "For the agent", "One");
      const path = `/documents/${doc.id}`;
      expect(await stack.call(200, path, agent)).toEqual({ ...doc, ...notFollowed } as never);
      const save = { title: doc.title, content: "By the agent", version: 1 };
      expect(await stack.put(path, save, agent)).toMatchObject({
        outcome: "updated",
        document: { lastSavedBy: { userId: agent.id, kind: "agent" } },
      } as never);
      await refuse(agent, ["POST", `${path}/archive`], manager.project);
      await refuse(
        agent,
        ["POST", "/document-types", { name: "Agent's" }],
        [403, "Document types require an organisation admin."],
      );
      expect((await stack.call<Page<Row>>(200, "/documents?q=agent", agent)).totalCount).toBe(1);
    });

    test("holds a document without a home to its source projects", async () => {
      const other = await newProject(initiative.id);
      const doc = await stack.create(nav, "Homeless", "One");
      const sources = async (...ids: string[]) => {
        const value = engine === "postgres" ? `{${ids.join(",")}}` : JSON.stringify(ids);
        await stack.run(`update project_documents set home_project_id = null,
          source_project_ids = '${value}' where id = '${doc.id}'`);
      };
      const path = `/documents/${doc.id}`;
      const save = (version: number, content: string): Send => [
        "PUT",
        path,
        { title: "Homeless", content, version },
      ];
      await sources(nav.id, other.id);
      expect(await stack.call(200, path, stack.viewer)).toMatchObject({ home: null });
      await refuse(stack.viewer, save(1, "Two"), contributor.project);
      await stack.call(200, path, stack.contributor, "PUT", save(1, "Two")[2]);
      await setArchived(other, true);
      await refuse(stack.contributor, save(2, "Three"), archivedHome.project);
      await setArchived(other, false);
      const adminOnly = [403, "Documents without a home require an organisation admin."] as const;
      await refuse(stack.lead, ["POST", `${path}/archive`], adminOnly);
      await refuse(
        stack.lead,
        ["PUT", `${path}/home`, { home: naming(nav), version: 2 }],
        adminOnly,
      );
      await sources(nav.id, secret.project.id);
      await refuse(stack.contributor, ["GET", path], missing);
      await sources();
      await refuse(stack.lead, ["GET", path], missing);
      await refuse(stack.admin, save(2, "Three"), [
        403,
        "An organisation admin must give this document a home before it can change.",
      ]);
      await stack.post(`${path}/archive`);
      expect(await stack.put(`${path}/home`, { home: naming(atlas), version: 3 })).toMatchObject({
        outcome: "updated",
        document: { version: 4, home: atlas },
      });
    });

    test("lets everyone read and edit in an organisation without initiative access", async () => {
      const doc = await stack.create(secret.project, "Open to all", "One");
      const setMode = (mode: string) =>
        stack.run(`update organisations set initiative_access_mode = '${mode}'`);
      await setMode("organisation");
      try {
        const { lead, waiting } = stack;
        const path = `/documents/${doc.id}`;
        expect(await stack.call(200, path, waiting)).toEqual({ ...doc, ...notFollowed } as never);
        const found = await stack.call<Page<Row>>(200, "/documents?q=open%20to%20all", waiting);
        expect(found).toMatchObject({ totalCount: 1, items: [{ usedIn: { totalCount: 1 } }] });
        const edit = { title: doc.title, content: "Two", version: 1 };
        await stack.put(path, edit, waiting);
        await refuse(waiting, ["POST", `${path}/archive`], manager.project);
        await refuse(lead, ["POST", `${path}/archive`], manager.project);
        const inInitiative = { title: "Mine", home: naming(atlas) };
        await refuse(waiting, ["POST", "/documents", inInitiative], manager.initiative);
        await stack.call(201, "/documents", stack.owner, "POST", inInitiative);
      } finally {
        await setMode("scoped");
      }
    });
  });
}
