import { expect, test } from "bun:test";
import { testDatabase } from "./entra-stack";
import { mcpEvidenceFixture } from "./mcp-evidence-fixture";

type Page = { items: { id: string; kind: string }[]; nextCursor: string | null };

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `REST and MCP share filtered activity and relation pages on ${engine}`,
    async () => {
      const api = await mcpEvidenceFixture(engine);
      try {
        const auth = await api.call("/api/v1/auth/dev/token", undefined, "POST", {
          email: "owner@example.test",
          organisation: "example-filters",
        });
        const { accessToken } = (await auth.json()) as { accessToken: string };
        async function post(path: string, body: object) {
          const response = await api.call("/api/v1" + path, accessToken, "POST", body);
          expect(response.ok).toBe(true);
          return ((await response.json()) as { id: string }).id;
        }
        const projectId = await post("/projects", { key: "FLT", name: "Filters" });
        const input = { projectId, title: "Sample", summary: "Example work" };
        const first = await post("/issues", input);
        const second = await post("/issues", input);
        const issue = await post("/issues", {
          ...input,
          relations: { blockedBy: [first, second] },
        });
        const get = (path: string) => api.call("/api/v1/issues/" + issue + "/" + path, accessToken);
        const tool = async (name: string, filters: object) => {
          const response = await api.call("/mcp", accessToken, "POST", {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "subspace_list_issue_" + name, arguments: { issue, ...filters } },
          });
          return (
            (await response.json()) as { result: { isError: boolean; structuredContent: Page } }
          ).result;
        };
        for (const body of ["First", "Second"]) await post(`/issues/${issue}/comments`, { body });
        const page = (await (await get("activity?kind=comment.created&limit=1")).json()) as Page;
        expect(page.items.map((row) => row.kind)).toEqual(["comment.created"]);
        expect(page.nextCursor).toBeString();
        const next = await tool("activity", { kind: "comment.created", cursor: page.nextCursor });
        expect(next.isError).toBe(false);
        expect(next.structuredContent.items.map((row) => row.kind)).toEqual(["comment.created"]);
        expect(next.structuredContent.items[0]?.id).not.toBe(page.items[0]?.id);
        expect(next.structuredContent.nextCursor).toBeNull();
        expect((await get("activity?kind=issue.created&cursor=" + page.nextCursor)).status).toBe(
          400,
        );
        expect((await get("activity?kind=comment..created")).status).toBe(400);
        expect((await tool("activity", { kind: "x." + "b".repeat(79) })).isError).toBe(true);
        await post(`/issues/${first}/archive`, {});
        const active = (await (
          await get("relations?kind=blockedBy&includeArchived=false")
        ).json()) as Page;
        expect(active.items.map((row) => row.id)).toEqual([second]);
        const all = await tool("relations", { kind: "blockedBy", includeArchived: true });
        expect(all.structuredContent.items.map((row) => row.id)).toEqual([first, second]);
        expect((await get("relations?kind=unknown")).status).toBe(400);
        expect((await tool("relations", { includeArchived: "false" })).isError).toBe(true);
      } finally {
        await api.close();
      }
    },
    30000,
  );
}
