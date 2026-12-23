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
    `issue status comments on ${engine}`,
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

      test("updates one status across REST and MCP and validates root filters", async () => {
        const { issue, path } = await createIssue("STATUS");
        const first = await call<Item>(200, `${path}/status`, admin, "PUT", { body: "Working" });
        expect(first).toMatchObject({ kind: "status", version: 1, needsAttention: false });
        expect(
          await tool("subspace_set_status_comment", {
            issue,
            body: "Done",
            version: first.version,
          }),
        ).toMatchObject({
          isError: false,
          structuredContent: { id: first.id, kind: "status", version: 2, body: "Done" },
        });
        expect(
          await tool("subspace_set_status_comment", { issue, body: "Late", version: 1 }),
        ).toMatchObject({
          isError: true,
          structuredContent: { status: 409, currentVersion: 2 },
        });
        const question = await call<Item>(201, path, admin, "POST", {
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
        expect(
          await tool("subspace_set_status_comment", { issue, body: "Allowed" }, editor),
        ).toMatchObject({
          isError: false,
          structuredContent: { actualAuthor: { userId: editor.id } },
        });
      });
    },
  );
}
