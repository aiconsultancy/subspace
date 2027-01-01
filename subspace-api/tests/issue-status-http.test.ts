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
for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `issue attribution and status comments on ${engine}`,
    () => {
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
            ? await isolatedDatabase("issue_status_comments")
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
            name: "Status",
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

      async function tool(name: string, args: object, person = admin) {
        const response = await api.call("/mcp", person.token, "POST", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
        expect(response.status).toBe(200);
        return (await response.json()).result;
      }

      async function createIssue(key: string) {
        const project = await call<Item>(201, "/projects", admin, "POST", {
          key,
          name: key,
          initiativeId,
        });
        const { id } = await call<Item>(201, "/issues", admin, "POST", {
          projectId: project.id,
          title: "Review the changes",
          summary: "Record progress.",
        });
        return { issue: id, path: `/issues/${id}/comments`, projectId: project.id };
      }

      test("keeps historical authors separate from the caller across REST and MCP", async () => {
        const { projectId } = await createIssue("IMPORT");
        const meta = { sourceSystem: "Archive", originalCreatedAt: "2020-05-04T10:00:00+02:00" };
        const originalCreatedAt = "2020-05-04T08:00:00.000Z";
        const provenance = {
          ...meta,
          originalCreatorName: "Historical author",
          originalIdentifier: "OLD-1",
        };
        const input = {
          projectId,
          title: "An earlier report",
          summary: "Import the report.",
          isImport: true,
          provenance,
        };
        await call(404, "/issues", editor, "POST", input);
        await grant(projectId, "viewer");
        await call(403, "/issues", editor, "POST", input);
        await grant(projectId, "contributor");
        const created = await call<Item>(201, "/issues", editor, "POST", input);
        const issue = created.id;
        const path = `/issues/${issue}`;
        const expected = {
          createdBy: { userId: editor.id },
          workedBy: [],
          provenance: { ...provenance, originalCreatedAt },
          lastActivity: { actor: { userId: editor.id }, data: { imported: true } },
        };
        expect(created).toMatchObject(expected);
        expect(created).not.toMatchObject({ createdAt: originalCreatedAt });
        expect(await tool("subspace_get_issue", { issue })).toMatchObject({
          structuredContent: expected,
        });
        for (const extra of [
          { isImport: false },
          { provenance },
          { workedBy: [] },
          { createdById: admin.id },
        ])
          await call(400, path, editor, "PATCH", {
            title: "Changed",
            version: created.version,
            ...extra,
          });
        expect(
          await call(200, path, editor, "PATCH", {
            title: "Changed",
            version: created.version,
            unusedClientField: true,
          }),
        ).toMatchObject({
          provenance: expected.provenance,
          createdBy: expected.createdBy,
        });
        const current = await call<Item>(201, `${path}/comments`, admin, "POST", {
          body: "Current",
        });
        expect(current).toMatchObject({ provenance: null });
        const before = await call<{ lastActivityAt: string; lastActivity: unknown }>(200, path);
        const source = { ...meta, originalAuthorDisplayName: "Earlier reviewer" };
        const result = await tool(
          "subspace_create_comment",
          { issue, body: "Historical", isImport: true, provenance: source },
          editor,
        );
        const { id: imported } = result.structuredContent;
        expect(await call(200, path)).toMatchObject({
          lastActivity: before.lastActivity,
          lastActivityAt: before.lastActivityAt,
        });
        const history = {
          actualAuthor: { userId: editor.id },
          displayCreatedAt: originalCreatedAt,
          provenance: { ...source, originalCreatedAt },
        };
        const saved = await call<Item & { createdAt: string }>(
          200,
          `${path}/comments/${imported}`,
          editor,
        );
        expect(saved).toMatchObject(history);
        expect(saved.createdAt).not.toBe(originalCreatedAt);
        expect(await call(200, `/issue-comments/${imported}/location`)).toMatchObject({
          root: history,
        });
        expect(await call(200, `${path}/activity`)).toMatchObject({
          items: expect.arrayContaining([
            expect.objectContaining({
              kind: "comment.created",
              displayAt: originalCreatedAt,
              actor: expect.objectContaining({ userId: editor.id }),
              data: expect.objectContaining({ imported: true }),
            }),
          ]),
        });
        const page = await call<{ items: Item[]; nextCursor: string }>(
          200,
          `${path}/comments?limit=1`,
        );
        expect(page.items).toMatchObject([history]);
        expect(
          await tool("subspace_list_comments", { issue, cursor: page.nextCursor }),
        ).toMatchObject({ structuredContent: { items: [{ id: current.id }] } });
        const commentPath = `${path}/comments/${imported}`;
        await call(400, commentPath, editor, "PUT", {
          body: "Rewritten",
          version: 1,
          provenance: source,
        });
        await call(403, commentPath, admin, "PUT", { body: "Other author", version: 1 });
        expect(
          await call(200, commentPath, editor, "PUT", { body: "Corrected", version: 1 }),
        ).toMatchObject(history);
      });

      test("names the saved issue when its reply cannot be read", async () => {
        const { projectId } = await createIssue("LOST");
        const input = { projectId, title: "Saved", summary: "Only its reply is lost." };
        await execute("alter table issue_todos rename to unread_todos");
        try {
          expect(await call(500, "/issues", admin, "POST", input)).toMatchObject({
            type: "urn:subspace:problem:saved-not-read",
            savedIssue: "LOST-3",
            currentVersion: 1,
          });
        } finally {
          await execute("alter table unread_todos rename to issue_todos");
        }
        expect(await call(200, "/issues/LOST-3")).toMatchObject({ title: "Saved", version: 1 });
      });

      test("refuses forged or invalid sources and hides imports outside the project", async () => {
        const { issue, path, projectId } = await createIssue("PRIVATE");
        const provenance = { sourceSystem: "Archive", originalIdentifier: "OLD-2" };
        const input = {
          projectId,
          title: "A report",
          summary: "Record the date.",
          isImport: true,
          provenance,
        };
        for (const extra of [
          { isImport: false },
          { provenance: undefined },
          { createdById: editor.id },
          { workedBy: [] },
          ...[
            { sourceSystem: " " },
            { originalIdentifier: "a\nb" },
            { originalUrl: "javascript:alert(1)" },
            { originalUrl: "https://reader@example.com/issue" },
            { originalCreatedAt: "2024-02-31T12:00:00Z" },
            { originalCreatedAt: "2024-03-01T10:30:00" },
            { originalCreatedAt: "2999-01-01T00:00:00Z" },
            { userId: editor.id },
          ].map((fields) => ({ provenance: { ...provenance, ...fields } })),
        ])
          await call(400, "/issues", admin, "POST", { ...input, ...extra });
        const source = { sourceSystem: "Archive", originalAuthorDisplayName: "Reviewer" };
        const note = { body: "Original", isImport: true, provenance: source };
        await call(400, path, admin, "POST", { ...note, actualAuthor: { userId: editor.id } });
        await call(400, path, admin, "POST", {
          ...note,
          provenance: { ...source, originalUrl: "https://reader@example.com" },
        });
        const result = await tool("subspace_create_issue", { ...input, project: "PRIVATE" });
        expect(result).toMatchObject({
          isError: false,
          structuredContent: { projectId, title: input.title, version: 1 },
        });
        const created = result.structuredContent;
        expect(await tool("subspace_get_issue", { issue: created.id })).toMatchObject({
          structuredContent: { provenance, createdBy: { userId: admin.id } },
        });
        const comment = await call<Item>(201, path, admin, "POST", note);
        await call(404, `/issues/${created.id}`, editor);
        await call(404, path, editor);
        expect(await tool("subspace_get_issue", { issue: created.id }, editor)).toMatchObject({
          isError: true,
          structuredContent: { status: 404 },
        });
        expect(await tool("subspace_list_comments", { issue }, editor)).toMatchObject({
          isError: true,
          structuredContent: { status: 404 },
        });
        await grant(projectId, "viewer");
        await call(403, path, editor, "POST", note);
        expect(await tool("subspace_list_comments", { issue }, editor)).toMatchObject({
          structuredContent: { items: [{ provenance: source }] },
        });
        await call(200, `${path}/${comment.id}/delete`, admin, "POST", { version: 1 });
        expect(await call(200, path, editor)).toMatchObject({ items: [{ provenance: null }] });
        expect(JSON.stringify(await call(200, `/issues/${issue}/activity`, editor))).not.toContain(
          "Reviewer",
        );
      });

      test("retains each assigned agent once, including assignments through a tracker", async () => {
        const { projectId } = await createIssue("HISTORY");
        const agent = crypto.randomUUID();
        const columns = engine === "sqlite" ? ",agent_name_key" : "";
        const name = engine === "sqlite" ? ",'pilot'" : "";
        await execute(`insert into users (id, organisation_id, subject, display_name, agent_rank,
          agent_fleet, agent_model, registered_by_id${columns})
          select '${agent}', organisation_id, 'pilot', 'Pilot', 'captain', 'north', 'example', id${name}
          from users where id = '${admin.id}'`);
        await execute("update organisations set initiative_access_mode = 'organisation'");
        try {
          const input = { projectId, title: "Route", summary: "Plan a route." };
          const tracker = await call<Item>(201, "/issues", admin, "POST", {
            ...input,
            type: "tracker",
            assigneeId: agent,
          });
          const worker = { person: { userId: agent, kind: "agent" }, reason: "assigned" };
          expect(tracker).toMatchObject({ workedBy: [worker], assignee: { userId: agent } });
          const child = await call<Item>(201, "/issues", admin, "POST", {
            ...input,
            parentId: tracker.id,
          });
          expect(child).toMatchObject({ workedBy: [], provenance: null });
          const path = `/issues/${child.id}`;
          const parent = await call<Item>(200, `/issues/${tracker.id}`);
          await call(200, `/issues/${tracker.id}`, admin, "PATCH", {
            version: parent.version,
            assigneeId: agent,
            assignUnassignedChildren: true,
          });
          const assigned = await call<Item & { workedBy: unknown[] }>(200, path);
          expect(assigned).toMatchObject({ workedBy: [worker] });
          let version = assigned.version;
          for (const assigneeId of [admin.id, null, agent, null]) {
            const result = await call<Item>(200, path, admin, "PATCH", { version, assigneeId });
            expect(result).toMatchObject({ workedBy: assigned.workedBy });
            version = result.version;
          }
          expect(await tool("subspace_get_issue", { issue: child.id })).toMatchObject({
            structuredContent: { assignee: null, workedBy: assigned.workedBy },
          });
          expect(await call(200, "/issues?project=HISTORY")).toMatchObject({
            items: expect.arrayContaining([
              expect.objectContaining({ id: child.id, workedBy: assigned.workedBy }),
            ]),
          });
        } finally {
          await execute("update organisations set initiative_access_mode = 'scoped'");
        }
      });

      test("updates one status across REST and MCP and validates root filters", async () => {
        const { issue, path } = await createIssue("STATUS");
        const commentReceipt = async (name: string, args: object) => {
          const result = await tool(name, { issue, ...args });
          expect(result.isError).toBe(false);
          expect(result.structuredContent).not.toHaveProperty("body");
          return result.structuredContent;
        };
        const first = await call<Item>(200, `${path}/status`, admin, "PUT", { body: "Working" });
        expect(first).toMatchObject({ kind: "status", version: 1, needsAttention: false });
        const status = await commentReceipt("subspace_set_status_comment", {
          body: "Done",
          version: first.version,
        });
        expect(status).toMatchObject({ id: first.id, kind: "status", version: 2 });
        expect(
          await tool("subspace_set_status_comment", { issue, body: "Late", version: 1 }),
        ).toMatchObject({
          isError: true,
          structuredContent: { status: 409, currentVersion: 2 },
        });
        const question = await commentReceipt("subspace_create_comment", {
          body: "Ready?",
          needsAttention: true,
        });
        expect(question).toMatchObject({ kind: "comment", needsAttention: true });
        const listing = await call<{ items: Item[] }>(200, path);
        expect(listing.items).toHaveLength(2);
        expect(await call(200, `${path}?from=people&kind=comment,status&kind=update`)).toEqual(
          listing,
        );
        expect(await call(200, `${path}?from=agents`)).toMatchObject({ items: [] });
        expect(
          await tool("subspace_list_comments", { issue, from: "people", kind: ["status"] }),
        ).toMatchObject({
          isError: false,
          structuredContent: { items: [{ id: first.id, body: "Done" }] },
        });
        for (const query of [
          "from=unknown",
          "kind=",
          "kind=comment,other",
          "kind=update&kind=other",
        ])
          await call(400, `${path}?${query}`);
        for (const input of [
          { from: "other" },
          { kind: [] },
          { kind: "comment" },
          { kind: ["other"] },
        ])
          expect(await tool("subspace_list_comments", { issue, ...input })).toMatchObject({
            isError: true,
            structuredContent: { status: 400 },
          });
        const rootId = question.id;
        const commentPath = `${path}/${rootId}`;
        expect(listing.items.find(({ id }) => id === rootId)).toMatchObject({ body: "Ready?" });
        const edited = await commentReceipt("subspace_edit_comment", {
          commentId: rootId,
          version: question.version,
          body: "Ready for review?",
        });
        expect(await call(200, commentPath)).toMatchObject({ body: "Ready for review?" });
        const resolved = await commentReceipt("subspace_set_comment_resolution", {
          rootId,
          version: edited.version,
          resolved: true,
        });
        expect(resolved).toMatchObject({ resolved: true });
        const archived = await commentReceipt("subspace_set_comment_archive", {
          rootId,
          version: resolved.version,
          archived: true,
        });
        expect(archived).toMatchObject({
          archivedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/),
        });
        const restored = await commentReceipt("subspace_set_comment_archive", {
          rootId,
          version: archived.version,
          archived: false,
        });
        expect(restored).toMatchObject({ archivedAt: null });
        const deleted = await commentReceipt("subspace_delete_comment", {
          commentId: rootId,
          version: restored.version,
        });
        expect(deleted).toMatchObject({ deletedAt: expect.any(String) });
      });

      test("checks read and write access before disclosing a status", async () => {
        const { issue, path, projectId } = await createIssue("SCOPED");
        await call(200, `${path}/status`, admin, "PUT", { body: "Visible to readers" });
        await call(404, `${path}?kind=status`, editor);
        expect(
          await tool("subspace_set_status_comment", { issue, body: "Hidden" }, editor),
        ).toMatchObject({
          isError: true,
          structuredContent: { status: 404 },
        });
        await grant(projectId, "viewer");
        expect(await call(200, `${path}?kind=status`, editor)).toMatchObject({
          items: [{ body: "Visible to readers" }],
        });
        await call(403, `${path}/status`, editor, "PUT", { body: "Read only" });
        expect(
          await tool("subspace_set_status_comment", { issue, body: "Read only" }, editor),
        ).toMatchObject({
          isError: true,
          structuredContent: { status: 403 },
        });
        await grant(projectId, "contributor");
        const status = await tool(
          "subspace_set_status_comment",
          { issue, body: "Allowed" },
          editor,
        );
        expect(status).toMatchObject({
          isError: false,
          structuredContent: { kind: "status", version: 1 },
        });
        expect(await call(200, `${path}/${status.structuredContent.id}`, editor)).toMatchObject({
          actualAuthor: { userId: editor.id },
        });
      });
    },
  );
}
