import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

type Member = { id: string; token: string };
type Issue = { identifier: string; id: string; version: number };
type InboxItem = {
  id: string;
  type: string;
  issueId: string;
  actorKind: string | null;
  isRead: boolean;
};
type InboxPage = { items: InboxItem[]; nextCursor: string | null };
const inbox = "/notifications";

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(
    `notification endpoints on ${engine}`,
    () => {
      let dispose: (() => Promise<void>) | undefined;
      let api: Awaited<ReturnType<typeof startApi>>;
      let alex: Member;
      let sam: Member;
      let other: Member;
      let reader: Member;
      let projectId: string;

      async function request<T>(
        status: number,
        path: string,
        member: Member,
        method = "GET",
        data?: unknown,
      ) {
        const response = await api.call(`/api/v1${path}`, member.token, method, data);
        const body = await response.json();
        expect(response.status, JSON.stringify(body)).toBe(status);
        return body as T;
      }

      async function tool(member: Member, name: string, args: object) {
        const response = await api.call("/mcp", member.token, "POST", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
        expect(response.status).toBe(200);
        return (await response.json()).result;
      }

      beforeAll(async () => {
        const tenant = await entraTenant();
        const fixture =
          engine === "postgres"
            ? await isolatedDatabase("notifications_http")
            : await isolatedSqliteDatabase();
        dispose = fixture.drop;
        const sqliteEnv: Record<string, string> =
          "path" in fixture
            ? { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path }
            : {};
        api = await startApi(
          "url" in fixture ? fixture.url : undefined,
          {
            ...tenant.env,
            ...sqliteEnv,
            ENTRA_ADMIN_ROLE: "Example.Admin",
          },
          tenant.fetchRemote,
        );

        async function signIn(name: string, roles: string[] = []) {
          const token = await tenant.sign(crypto.randomUUID(), { name, roles });
          const { userId } = await request<{ userId: string }>(200, "/me", { id: "", token });
          return { id: userId, token };
        }

        alex = await signIn("Alex", ["Example.Admin"]);
        sam = await signIn("Sam");
        other = await signIn("Example Member");
        reader = await signIn("Example Reader");
        const project = await request<{ id: string }>(201, "/projects", alex, "POST", {
          key: "ACME",
          name: "Example Project",
        });
        projectId = project.id;
      });

      afterAll(async () => {
        await api?.close();
        await dispose?.();
      });

      test("refuses human crew attribution before changing personal state through REST or MCP", async () => {
        const relayedCrew = { name: "Tern", model: "example-model" };
        const view = {
          name: "My work",
          visibility: "personal",
          definition: { version: 2, tab: "all" },
          relayedCrew,
        };
        const issue = await request<Issue>(201, "/issues", alex, "POST", {
          projectId,
          title: "Review notes",
          summary: "Check the latest draft",
        });
        await request(400, "/issue-views", alex, "POST", view);
        await request(400, "/notifications/read-all", alex, "POST", { relayedCrew });
        await request(400, `/issues/${issue.id}/subscription`, alex, "PUT", {
          subscribed: false,
          relayedCrew,
        });
        for (const [name, args] of [
          ["subspace_create_issue_view", view],
          ["subspace_mark_all_notifications_read", { relayedCrew }],
          ["subspace_set_issue_subscription", { issue: issue.id, subscribed: false, relayedCrew }],
        ] as const) {
          const result = await tool(alex, name, args);
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result.content)).toContain("Only a captain");
        }
        const { name, visibility, definition } = view;
        const created = await tool(alex, "subspace_create_issue_view", {
          name,
          visibility,
          definition,
        });
        const { id: viewId, version } = created.structuredContent;
        const saved = { id: viewId, name, visibility, version };
        expect(created.structuredContent).toEqual({ ...saved, id: expect.any(String), version: 1 });
        const edited = await tool(alex, "subspace_update_issue_view", {
          viewId,
          version,
          name: "All work",
        });
        const updated = { ...saved, name: "All work", version: 2 };
        expect(edited.structuredContent).toEqual(updated);
        expect(await request(200, `/issue-views/${viewId}`, alex)).toMatchObject({
          ...updated,
          definition,
        });
        const deleted = await tool(alex, "subspace_delete_issue_view", { viewId, version: 2 });
        expect(deleted.structuredContent).toEqual(updated);
      });

      test("creates one assignment notice and reassigns without notifying the old assignee again", async () => {
        const create = (assigneeId: string, description?: string) =>
          request<Issue>(201, "/issues", alex, "POST", {
            projectId,
            title: "Review the report",
            summary: "Check the figures",
            assigneeId,
            description,
          });
        const edit = (issue: Issue, assigneeId: string | null) =>
          request<Issue>(200, `/issues/${issue.id}`, alex, "PATCH", {
            version: issue.version,
            assigneeId,
          });
        const notices = async (member: Member) =>
          (await request<InboxPage>(200, inbox, member)).items;

        // Assigning and mentioning the same person together still leaves one notice.
        const assigned = await create(sam.id, `@[Sam](member:${sam.id})`);
        expect(await notices(sam)).toMatchObject([
          {
            type: "issueAssigned",
            actorUserId: alex.id,
            actorKind: "human",
            issueId: assigned.id,
            recordIdentifier: assigned.identifier,
            body: "Alex assigned you an issue.",
          },
        ]);
        const reassigned = await edit(assigned, other.id);
        const repeated = await edit(reassigned, other.id);
        const unassigned = await edit(repeated, null);
        await edit(unassigned, alex.id);
        await create(alex.id);

        expect(await notices(sam)).toMatchObject([{ type: "issueAssigned", issueId: assigned.id }]);
        expect(await notices(other)).toMatchObject([
          { type: "issueAssigned", issueId: assigned.id },
        ]);
        expect(await notices(alex)).toEqual([]);
      });

      test("decodes filters in REST and MCP and marks only the matching notices", async () => {
        const assigned = await request<Issue>(201, "/issues", alex, "POST", {
          projectId,
          title: "Check the report",
          summary: "Read the report",
          assigneeId: reader.id,
        });
        await request(201, `/issues/${assigned.id}/comments`, alex, "POST", {
          body: "Add the totals.",
        });
        await request(201, `/issues/${assigned.id}/comments`, alex, "POST", {
          body: "Add a citation.",
        });
        await request(201, `/issues/${assigned.id}/comments`, sam, "POST", {
          body: "Add a chart.",
        });
        await request(201, `/issues/${assigned.id}/comments`, alex, "POST", {
          body: `@[Example Reader](member:${reader.id}) please review.`,
        });

        const query =
          "types=mentioned,issueAssigned&types=issueCommentAdded&from=people&important=true";
        const listed = await request<InboxPage>(200, `${inbox}?${query}`, reader);
        const thisIssue = listed.items.filter(({ issueId }) => issueId === assigned.id);
        expect(thisIssue.map(({ type }) => type).sort()).toEqual([
          "issueAssigned",
          "issueCommentAdded",
          "issueCommentAdded",
          "issueCommentAdded",
          "mentioned",
        ]);
        for (const route of [inbox, `${inbox}/unread-counts`]) {
          for (const query of [
            "types=mentioned,unknown",
            "from=unknown",
            "types=",
            "from=",
            "important=",
          ]) {
            await request(400, `${route}?${query}`, reader);
          }
        }
        const readAll = `${inbox}/read-all`;
        const counts = () => request(200, `${inbox}/unread-counts`, reader);
        const unreadBefore = await counts();
        expect(unreadBefore).toMatchObject({ total: 5 });
        await request(400, readAll, reader, "POST", { type: ["mentioned"] });
        expect(await counts()).toEqual(unreadBefore);
        await request(400, readAll, reader, "POST", { types: [] });
        await request(400, readAll, reader, "POST", { types: ["unknown"] });
        await request(400, readAll, reader, "POST", { from: "unknown" });
        await request(400, readAll, reader, "POST", null);
        for (const name of [
          "subspace_list_notifications",
          "subspace_mark_all_notifications_read",
        ]) {
          expect(await tool(reader, name, { types: [] })).toMatchObject({
            isError: true,
            structuredContent: { status: 400 },
          });
        }
        expect(await counts()).toEqual(unreadBefore);

        const filters = { types: ["issueCommentAdded"], from: "people", important: true };
        expect(
          await request(
            200,
            `${inbox}/unread-counts?types=issueCommentAdded&from=people&important=true`,
            reader,
          ),
        ).toEqual({ total: 3, groups: [{ type: "issueCommentAdded", from: "people", count: 3 }] });
        expect(
          await tool(reader, "subspace_list_notifications", { ...filters, unreadOnly: true }),
        ).toMatchObject({
          isError: false,
          structuredContent: {
            items: thisIssue.filter(({ type }) => type === "issueCommentAdded"),
          },
        });

        expect(
          await tool(reader, "subspace_mark_all_notifications_read", {
            ...filters,
            from: "agents",
          }),
        ).toMatchObject({ isError: false, structuredContent: { count: 0 } });
        expect(
          await tool(reader, "subspace_mark_all_notifications_read", {
            ...filters,
            types: ["mentioned"],
          }),
        ).toMatchObject({ isError: false, structuredContent: { count: 1 } });
        expect(await request(200, readAll, reader, "POST", filters)).toEqual({ count: 3 });
        const unread = await request<InboxPage>(200, `${inbox}?unreadOnly=true`, reader);
        expect(unread.items.filter(({ issueId }) => issueId === assigned.id)).toMatchObject([
          { type: "issueAssigned", actorKind: "human", isRead: false },
        ]);
        expect(await request(200, readAll, reader, "POST")).toEqual({ count: unread.items.length });
        expect(await request(200, `${inbox}/unread-counts`, reader)).toEqual({
          total: 0,
          groups: [],
        });
      });
    },
  );
}
