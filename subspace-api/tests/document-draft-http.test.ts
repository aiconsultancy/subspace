import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  entraTenant,
  isolatedDatabase,
  signedInPerson,
  startApi,
  testDatabase,
} from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Person = Awaited<ReturnType<typeof signedInPerson>>;
type Item = { id: string; version: number };
type Draft = { token: string; baseRevision: number; title: string; content: string };
type State = { latestRevision: number; draft: Draft | null };
const next = { baseRevision: 1, title: " Revised document ", content: "Next draft." };

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`document drafts on ${engine}`, () => {
    let close: (() => Promise<void>) | undefined;
    let execute: (sql: string) => Promise<void>;
    let api: Awaited<ReturnType<typeof startApi>>;
    let admin: Person;
    let editor: Person;
    let initiativeId: string;

    beforeAll(async () => {
      const tenant = await entraTenant();
      const fixture =
        engine === "postgres"
          ? await isolatedDatabase("document_drafts")
          : await isolatedSqliteDatabase();
      close = fixture.drop;
      if ("client" in fixture) {
        execute = async (sql) => {
          await fixture.client.query(sql);
        };
      } else {
        execute = async (sql) => {
          using db = new Database(fixture.path);
          db.run(sql);
        };
      }
      api = await startApi(
        "url" in fixture ? fixture.url : undefined,
        {
          ...tenant.env,
          ...("path" in fixture
            ? { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path }
            : {}),
          ENTRA_ADMIN_ROLE: "Example.Admin",
        },
        tenant.fetchRemote,
      );
      admin = await signedInPerson(tenant, api, "Alex", ["Example.Admin"]);
      editor = await signedInPerson(tenant, api, "Sam");
      await execute("update organisations set initiative_access_mode = 'scoped'");
      initiativeId = (
        await call<Item>(201, "/initiatives", admin, "POST", {
          name: "Documents",
          ownerId: admin.id,
        })
      ).id;
    }, 20_000);

    afterAll(async () => {
      await api?.close();
      await close?.();
    });

    async function call<T>(
      status: number,
      path: string,
      person = admin,
      method = "GET",
      body?: unknown,
    ) {
      const response = await api.call(`/api/v1${path}`, person.token, method, body);
      const value = await response.json();
      expect(response.status, JSON.stringify(value).slice(0, 500)).toBe(status);
      return value as T;
    }

    async function grant(project: string, role: "contributor" | "viewer") {
      const path = `/projects/${project}/members`;
      const { version } = await call<Item>(200, path);
      await call(200, `${path}/${editor.id}`, admin, "PUT", { version, role });
    }

    async function revoke(project: string) {
      const path = `/projects/${project}/members`;
      const { version } = await call<Item>(200, path);
      await call(200, `${path}/${editor.id}?version=${version}`, admin, "DELETE");
    }

    async function project(key: string) {
      return call<Item>(201, "/projects", admin, "POST", { key, name: key, initiativeId });
    }

    async function createDocument(key: string) {
      const source = await project(key);
      const path = `/projects/${source.id}/documents`;
      const doc = await call<Item>(201, path, admin, "POST", {
        version: source.version,
        title: "First document",
        content: "First edition.",
      });
      return { source, doc, path };
    }

    async function failDraftDelete() {
      if (engine === "postgres") {
        await execute(`create function refuse_draft_delete() returns trigger language plpgsql as
          $$ begin raise exception 'Fixture rollback'; end $$;
          create trigger fail_draft_delete before delete on document_drafts
          for each row execute function refuse_draft_delete()`);
      } else {
        await execute(`create trigger fail_draft_delete before delete on document_drafts
          begin select raise(abort, 'Fixture rollback'); end`);
      }
    }

    async function allowDraftDelete() {
      await execute(
        engine === "postgres"
          ? "drop trigger fail_draft_delete on document_drafts; drop function refuse_draft_delete()"
          : "drop trigger fail_draft_delete",
      );
    }

    test("round-trips an issue draft across the old and new content boundaries", async () => {
      const host = await project("LARGE");
      const issue = await call<Item>(201, "/issues", admin, "POST", {
        projectId: host.id,
        title: "Large plan",
        summary: "Document size boundaries",
      });
      const path = `/issues/${issue.id}/documents`;
      const first = { type: "spec", title: "Plan", content: "x".repeat(65_536) };
      const doc = await call<Item>(201, path, admin, "POST", first);
      const draftPath = `/projects/LARGE/document-drafts/issue/${doc.id}`;
      const draft = await call<State>(200, draftPath, admin, "PUT", {
        ...next,
        content: first.content + "x",
      });
      expect(draft.draft?.content).toHaveLength(65_537);

      const content = "🚀".repeat(100_000);
      const saved = await call<State>(200, draftPath, admin, "PUT", {
        ...next,
        token: draft.draft!.token,
        content,
      });
      const token = saved.draft!.token;
      await call(400, draftPath, admin, "PUT", { ...next, token, content: content + "x" });
      expect(await call(200, draftPath)).toEqual(saved);
      await call(200, `${draftPath}/publish`, admin, "POST", { token });
      expect(await call(200, `/documents/${doc.id}/revisions/2`)).toMatchObject({ content });
      await call(400, path, admin, "POST", { ...first, content: content + "x" });
    });

    test("only the document content can exceed the normal MCP envelope budget", async () => {
      const host = await project("TOOLS");
      const issue = await call<Item>(201, "/issues", admin, "POST", {
        projectId: host.id,
        title: "MCP documents",
        summary: "Document request size",
      });
      const invoke = (name: string, args: object) =>
        api.call("/mcp", admin.token, "POST", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
      const content = '文"'.repeat(100_000);
      const args = { issue: issue.id, type: "spec", title: "Plan", content };
      const created = await invoke("subspace_create_document", args);
      expect(created.status).toBe(200);
      const receipt = async (response: Response) => {
        const bytes = await response.arrayBuffer();
        expect(bytes.byteLength).toBeLessThan(4_000);
        const { result } = JSON.parse(Buffer.from(bytes).toString()) as {
          result: { isError: boolean; structuredContent: { id: string; revision: number } };
        };
        expect(result.isError).toBe(false);
        return result.structuredContent;
      };
      const { id: document, revision } = await receipt(created);
      expect(revision).toBe(1);
      expect(await call(200, `/documents/${document}/revisions/1`)).toMatchObject({ content });
      const edit = { document, baseRevision: 1, content: "界".repeat(200_000) };
      const updated = await invoke("subspace_update_document", edit);
      expect(updated.status).toBe(200);
      expect(await receipt(updated)).toMatchObject({ id: document, revision: 2 });
      expect(await call(200, `/documents/${document}/revisions/2`)).toMatchObject({
        content: edit.content,
      });
      expect(
        (await invoke("subspace_update_document", { ...edit, content: edit.content + "x" })).status,
      ).toBe(413);
      expect((await invoke("subspace_create_issue", args)).status).toBe(413);
      expect(
        (
          await invoke("subspace_create_document", {
            ...args,
            note: edit.content,
            content: "short",
          })
        ).status,
      ).toBe(413);
      expect(
        (await invoke("subspace_create_document", { ...args, extra: "x".repeat(256_000) })).status,
      ).toBe(413);
    });

    test("a home move blocks a versioned publish and keeps the private draft for retry", async () => {
      const { source, doc } = await createDocument("MOVE");
      const path = `/projects/${source.id}/document-drafts/project/${doc.id}`;
      const saved = await call<State>(200, path, admin, "PUT", next);
      const token = saved.draft!.token;
      const moved = await call<{ document: Item }>(200, `/documents/${doc.id}/home`, admin, "PUT", {
        version: doc.version,
        home: { kind: "initiative", initiativeId },
      });
      expect(moved.document).toMatchObject({ version: doc.version + 1, revisionNumber: 1 });
      const publish = (status: number, documentVersion: number) =>
        call(status, `${path}/publish`, admin, "POST", { token, documentVersion });
      await publish(400, 0);
      expect(await publish(409, doc.version)).toMatchObject({
        currentVersion: moved.document.version,
      });
      expect(await call(200, path)).toEqual(saved);
      expect(await publish(200, moved.document.version)).toEqual({
        latestRevision: 2,
        draft: null,
      });
    });

    test("isolates authors and tabs, checks bases and retains project revision authors", async () => {
      const { source, doc, path } = await createDocument("DRAFT");
      await grant(source.id, "contributor");
      const draftPath = `/projects/DRAFT/document-drafts/project/${doc.id}`;
      const revisions = `${path}/${doc.id}/revisions`;
      expect(await call<State>(200, draftPath, editor)).toEqual({ latestRevision: 1, draft: null });
      await call(400, draftPath, admin, "PUT", { ...next, token: null });
      const first = await call<State>(200, draftPath, admin, "PUT", next);
      expect(first.draft?.title).toBe("Revised document");
      const privateRead = await api.call(`/api/v1${draftPath}`, editor.token);
      expect(privateRead.status).toBe(200);
      expect(privateRead.headers.get("cache-control")).toBe("private, no-store");
      expect(await privateRead.json()).toEqual({ latestRevision: 1, draft: null });
      await call(409, `${draftPath}/discard`, editor, "POST", { token: first.draft!.token });
      await call(409, draftPath, editor, "PUT", { ...next, baseRevision: 2 });
      const token = first.draft!.token;
      const tabs = await Promise.all(
        ["Window one", "Window two"].map((content) =>
          api.call(`/api/v1${draftPath}`, admin.token, "PUT", { ...next, token, content }),
        ),
      );
      expect(tabs.map((res) => res.status).sort()).toEqual([200, 409]);
      const winning = await call<State>(200, draftPath);
      expect(winning.draft!.token).not.toBe(token);
      const saved = await call<State>(200, draftPath, admin, "PUT", {
        ...next,
        token: winning.draft!.token,
        content: "Recovered from the other tab.",
      });
      expect(saved.draft!.token).not.toBe(winning.draft!.token);
      await call(409, `${draftPath}/publish`, admin, "POST", { token });
      const max = "文".repeat(200_000);
      await call(400, draftPath, editor, "PUT", { ...next, content: max + "a" });
      const other = await call<State>(200, draftPath, editor, "PUT", { ...next, content: max });
      await call(200, `${draftPath}/publish`, editor, "POST", { token: other.draft!.token });
      const snapshot = await call(200, `${revisions}/2`, editor);
      expect(snapshot).toMatchObject({ content: max, authorUserId: editor.id });
      expect(await call(200, revisions)).toMatchObject({
        items: [
          { number: 2, authorUserId: editor.id },
          { number: 1, authorUserId: admin.id },
        ],
      });
      await call(409, `${draftPath}/publish`, admin, "POST", { token: saved.draft!.token });
      expect(await call(200, draftPath)).toMatchObject({ latestRevision: 2, draft: saved.draft });
      await call(200, `${draftPath}/discard`, admin, "POST", { token: saved.draft!.token });
      await call(409, draftPath, admin, "PUT", next);
      const unchanged = await call<State>(200, draftPath, admin, "PUT", {
        baseRevision: 2,
        title: "Revised document",
        content: max,
      });
      expect(
        await call(200, `${draftPath}/publish`, admin, "POST", {
          token: unchanged.draft!.token,
        }),
      ).toEqual({ latestRevision: 2, draft: null });
      await call(404, `${revisions}/3`);
      await execute("update project_document_revisions set author_id = null where number = 2");
      expect(await call(200, `${revisions}/2`)).toMatchObject({ authorUserId: null });
      expect(await call(200, revisions)).toMatchObject({
        items: [{ authorUserId: null }, { authorUserId: admin.id }],
      });
    });

    test("rechecks shared project links, source grants and archive state and rolls back publication", async () => {
      const { source, doc, path } = await createDocument("SOURCE");
      const host = await project("HOST");
      const hostPath = `/projects/${host.id}/documents`;
      await project("UNLINKED");
      await call<Item>(200, `${hostPath}/attach`, admin, "POST", {
        version: host.version,
        documentIds: [doc.id],
      });
      const draftPath = `/projects/HOST/document-drafts/project/${doc.id}`;
      const sourcePath = `/projects/SOURCE/document-drafts/project/${doc.id}`;
      await grant(host.id, "contributor");
      await grant(source.id, "viewer");
      await call(200, `${hostPath}/${doc.id}`, editor);
      await call(404, draftPath, editor, "PUT", next);
      await call(404, `/projects/UNLINKED/document-drafts/project/${doc.id}`);
      await grant(source.id, "contributor");
      const saved = await call<State>(200, draftPath, editor, "PUT", next);
      expect(await call(200, sourcePath, editor)).toEqual(saved);
      const finish = { token: saved.draft!.token };
      await grant(source.id, "viewer");
      await call(404, `${draftPath}/publish`, editor, "POST", finish);
      await grant(source.id, "contributor");
      await grant(host.id, "viewer");
      await call(404, `${draftPath}/publish`, editor, "POST", finish);
      await grant(host.id, "contributor");
      await call(200, `/projects/${source.id}/archive`, admin, "POST", {});
      await call(404, `${draftPath}/publish`, editor, "POST", finish);
      await call(200, `/projects/${source.id}/unarchive`, admin, "POST", {});
      await failDraftDelete();
      try {
        await call(500, `${draftPath}/publish`, editor, "POST", finish);
        expect(await call(200, draftPath, editor)).toEqual(saved);
        await call(404, `${path}/${doc.id}/revisions/2`);
      } finally {
        await allowDraftDelete();
      }
      expect(await call(200, `${draftPath}/publish`, editor, "POST", finish)).toEqual({
        latestRevision: 2,
        draft: null,
      });
      const current = await call<Item>(200, `/projects/${host.id}`);
      await call(200, `${hostPath}/detach`, admin, "POST", {
        version: current.version,
        documentIds: [doc.id],
      });
      await call(404, draftPath, editor);
      expect(await call(200, sourcePath, editor)).toEqual({ latestRevision: 2, draft: null });
    });

    test("preserves list, read and edit access when a valid legacy source becomes the home", async () => {
      const source = await project("MATRIXA");
      const host = await project("MATRIXB");
      const hostPath = `/projects/${host.id}/documents`;
      const cases = [
        { name: "One", sources: [source.id], readable: true, editable: true },
        { name: "Several", sources: [source.id, host.id], readable: true, editable: true },
        { name: "Duplicate", sources: [source.id, source.id], readable: true, editable: true },
        { name: "None", sources: [], readable: false, editable: false },
        { name: "Missing", sources: [crypto.randomUUID()], readable: false, editable: false },
      ];
      const docs = [];
      for (const entry of cases) {
        const path = `/projects/${source.id}/documents`;
        const { version } = await call<Item>(200, path);
        const { id } = await call<Item>(201, path, admin, "POST", {
          version,
          title: entry.name,
          content: "Published text.",
        });
        const sources =
          engine === "postgres" ? `{${entry.sources.join(",")}}` : JSON.stringify(entry.sources);
        await execute(`update project_documents set home_project_id = null,
          source_project_ids = '${sources}' where id = '${id}'`);
        docs.push({ ...entry, id });
      }
      await call(200, `${hostPath}/attach`, admin, "POST", {
        version: host.version,
        documentIds: docs.map(({ id }) => id),
      });

      const scopes: {
        person: Person;
        role: "viewer" | "contributor" | null;
        read: boolean;
        write: boolean;
        unrestricted?: boolean;
        unscoped?: boolean;
      }[] = [
        { person: editor, role: "viewer", read: true, write: false },
        { person: editor, role: "contributor", read: true, write: true },
        { person: editor, role: null, read: false, write: false },
        { person: admin, role: null, read: true, write: true, unrestricted: true },
        { person: editor, role: null, read: true, write: true, unrestricted: true, unscoped: true },
      ];
      await grant(host.id, "contributor");
      for (const backfilled of [false, true]) {
        if (backfilled) {
          await execute(`update project_documents set home_project_id = '${source.id}'
            where id = '${docs[0]!.id}'`);
        }
        for (const scope of scopes) {
          if (scope.role) await grant(source.id, scope.role);
          else if (!scope.unrestricted) await revoke(source.id);
          if (scope.unscoped)
            await execute("update organisations set initiative_access_mode = 'organisation'");
          try {
            const visible = docs.filter(
              (doc) => scope.unrestricted || (scope.read && doc.readable),
            );
            const { items } = await call<{ items: Item[] }>(200, hostPath, scope.person);
            expect(items.map(({ id }) => id).sort()).toEqual(visible.map(({ id }) => id).sort());
            for (const doc of docs) {
              await call(visible.includes(doc) ? 200 : 404, `${hostPath}/${doc.id}`, scope.person);
              const draftPath = `/projects/${host.id}/document-drafts/project/${doc.id}`;
              if (scope.write && doc.editable) {
                const saved = await call<State>(200, draftPath, scope.person, "PUT", next);
                await call(200, `${draftPath}/discard`, scope.person, "POST", {
                  token: saved.draft!.token,
                });
              } else {
                await call(404, draftPath, scope.person, "PUT", next);
              }
            }
          } finally {
            if (scope.unscoped)
              await execute("update organisations set initiative_access_mode = 'scoped'");
          }
        }
      }
    });

    test("a linked project's access cannot reveal a document or its private draft", async () => {
      const { source, doc } = await createDocument("HOME");
      const host = await project("LINK");
      const path = `/projects/${host.id}/documents`;
      await call(200, `${path}/attach`, admin, "POST", {
        version: host.version,
        documentIds: [doc.id],
      });
      await grant(host.id, "contributor");
      await grant(source.id, "contributor");
      const draftPath = `/projects/${host.id}/document-drafts/project/${doc.id}`;
      const saved = await call<State>(200, draftPath, editor, "PUT", next);
      await revoke(source.id);

      const linkedSources = engine === "postgres" ? `{${host.id}}` : JSON.stringify([host.id]);
      await execute(
        `update project_documents set source_project_ids = '${linkedSources}' where id = '${doc.id}'`,
      );
      for (const suffix of ["", "/recent", "/candidates"]) {
        const { items } = await call<{ items: Item[] }>(200, path + suffix, editor);
        expect(items.some(({ id }) => id === doc.id)).toBe(false);
      }
      for (const suffix of ["", "/revisions", "/revisions/1"])
        await call(404, `${path}/${doc.id}${suffix}`, editor);
      await call(404, draftPath, editor);
      const finish = { token: saved.draft!.token };
      await call(404, draftPath, editor, "PUT", { ...next, ...finish });
      await call(404, `${draftPath}/publish`, editor, "POST", finish);
      await call(404, `${draftPath}/discard`, editor, "POST", finish);
      await grant(source.id, "contributor");
      expect(await call(200, draftPath, editor)).toEqual(saved);
    });

    test("an initiative home uses its own readers and contributors", async () => {
      const home = await call<Item>(201, "/initiatives", admin, "POST", {
        name: "Initiative home",
        ownerId: admin.id,
      });
      const host = await project("INITDOC");
      const id = crypto.randomUUID();
      await execute(`insert into project_documents (id, organisation_id, home_initiative_id, author_id)
        select '${id}', organisation_id, id, owner_id from initiatives where id = '${home.id}'`);
      await execute(`insert into project_document_revisions (organisation_id, document_id, number, title, content, author_id)
        select organisation_id, id, 1, 'Initiative document', 'Published text.', author_id
        from project_documents where id = '${id}'`);
      const path = `/projects/${host.id}/documents`;
      await call(200, `${path}/attach`, admin, "POST", {
        version: host.version,
        documentIds: [id],
      });
      await grant(host.id, "contributor");
      const draftPath = `/projects/${host.id}/document-drafts/project/${id}`;
      await call(404, `${path}/${id}`, editor);
      await call(404, draftPath, editor, "PUT", next);

      const members = `/initiatives/${home.id}/members`;
      const grantHome = async (role: "viewer" | "contributor") => {
        const { version } = await call<Item>(200, members);
        await call(200, `${members}/${editor.id}`, admin, "PUT", { version, role });
      };
      await grantHome("viewer");
      expect(await call(200, path, editor)).toMatchObject({ items: [{ id }] });
      await call(200, `${path}/${id}/revisions/1`, editor);
      await call(404, draftPath, editor, "PUT", next);
      await grantHome("contributor");
      const saved = await call<State>(200, draftPath, editor, "PUT", next);
      expect(await call(200, draftPath, editor)).toEqual(saved);
      const { version } = await call<Item>(200, `/initiatives/${home.id}`);
      await call(200, `/initiatives/${home.id}/archive`, admin, "POST", { version });
      await call(200, `${path}/${id}`, editor);
      await call(404, draftPath, editor);
      await call(404, draftPath, admin);
      await execute("update organisations set initiative_access_mode = 'organisation'");
      try {
        await call(404, draftPath, editor);
      } finally {
        await execute("update organisations set initiative_access_mode = 'scoped'");
      }
    });

    test("refuses unknown sources and publication when a project revision or version is exhausted", async () => {
      const { doc } = await createDocument("LIMITS");
      const draftPath = `/projects/LIMITS/document-drafts/project/${doc.id}`;
      const document = `select r.document_id from project_document_references r
        join projects p on p.organisation_id = r.organisation_id and p.id = r.project_id
        where p.key = 'LIMITS'`;
      const emptySources = engine === "postgres" ? "'{}'" : "'[]'";
      await execute(
        `update project_documents set home_project_id = null, source_project_ids = ${emptySources} where id in (${document})`,
      );
      await call(404, draftPath, admin, "PUT", next);
      if (engine === "postgres") {
        await execute(
          `update project_documents set source_project_ids = array[null]::uuid[] where id in (${document})`,
        );
        await call(404, draftPath, admin, "PUT", next);
      }
      const sources = engine === "postgres" ? "array[p.id]" : "json_array(p.id)";
      await execute(`update project_documents set version = 2147483647,
        source_project_ids = (select ${sources} from projects p where p.key = 'LIMITS')
        where id in (${document})`);
      const saved = await call<State>(200, draftPath, admin, "PUT", next);
      const finish = { token: saved.draft!.token };
      await call(409, `${draftPath}/publish`, admin, "POST", finish);
      expect(await call(200, draftPath)).toEqual(saved);
      await call(200, `${draftPath}/discard`, admin, "POST", finish);

      await execute(
        `update project_document_revisions set number = 2147483647 where document_id in (${document})`,
      );
      await execute(
        `update project_documents set revision_number = 2147483647, version = 1 where id in (${document})`,
      );
      const last = await call<State>(200, draftPath, admin, "PUT", {
        ...next,
        baseRevision: 2147483647,
      });
      await call(409, `${draftPath}/publish`, admin, "POST", { token: last.draft!.token });
      expect(await call(200, draftPath)).toEqual(last);
    });

    test("applies issue revision checks atomically and preserves review evidence", async () => {
      const host = await project("ISSUE");
      await grant(host.id, "contributor");
      const issue = await call<Item>(201, "/issues", admin, "POST", {
        projectId: host.id,
        title: "Review fixture",
        summary: "Review fixture",
      });
      const doc = await call<Item>(201, `/issues/${issue.id}/documents`, admin, "POST", {
        type: "spec",
        title: "First specification",
        content: "First edition.",
      });
      const review = await call<Item>(201, `/issues/${issue.id}/reviews`, admin, "POST", {
        model: "example-reviewer",
        verdict: "approved",
        document: doc.id,
        documentRevision: 1,
      });
      const draftPath = `/projects/ISSUE/document-drafts/issue/${doc.id}`;
      const docPath = `/documents/${doc.id}`;
      const saved = await call<State>(200, draftPath, editor, "PUT", next);
      const finish = { token: saved.draft!.token };
      await call(200, `${docPath}/archive`, admin, "POST");
      await call(404, draftPath, editor);
      await call(200, `${docPath}/unarchive`, admin, "POST");
      await failDraftDelete();
      try {
        await call(500, `${draftPath}/publish`, editor, "POST", finish);
        expect(await call(200, draftPath, editor)).toEqual(saved);
        await call(404, `${docPath}/revisions/2`);
      } finally {
        await allowDraftDelete();
      }
      expect(await call(200, `${draftPath}/publish`, editor, "POST", finish)).toEqual({
        latestRevision: 2,
        draft: null,
      });
      expect(await call(200, `${docPath}/revisions/2`)).toMatchObject({
        authorUserId: editor.id,
        content: next.content,
      });
      expect(
        await call(200, `/issues/${issue.id}/reviews?document=${doc.id}&documentRevision=1`),
      ).toMatchObject({ items: [{ id: review.id }] });
    });
  });
}
