import { crewFixture } from "./crew-fixture";
import { expect, test } from "bun:test";
import type { Todo } from "../src/todo-model";
import { testDatabase } from "./entra-stack";
import { mcpEvidenceFixture } from "./mcp-evidence-fixture";

type Item = typeof Todo.Type;
type Page = { items: Item[] };
type Receipt = Pick<Item, "id" | "version" | "done" | "position">;

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `To-do attribution through REST and MCP on ${engine}`,
    async () => {
      const api = await mcpEvidenceFixture(engine);
      try {
        const { admin, captain, crew, request, tool } = await crewFixture(api);
        const { id: projectId } = await request<{ id: string }>(
          admin,
          "POST",
          "/api/v1/projects",
          { key: "TOD", name: "Example work" },
          201,
        );
        const { id: issue } = await request<{ id: string }>(
          admin,
          "POST",
          "/api/v1/issues",
          { projectId, title: "Release", summary: "Check the build" },
          201,
        );
        const path = "/api/v1/issues/" + issue + "/todos";
        const author = { name: "Builder", model: "Example 1" };
        const reviewer = { name: "Reviewer", model: "Example 2" };
        const input = {
          items: [{ text: "Build" }, { text: "Check" }, { text: "Publish" }],
          relayedCrew: author,
        };
        await request(admin, "POST", path, input, 400);
        expect(await tool(crew, "add_todos", { issue, ...input }, true)).toMatchObject({
          status: 400,
        });
        const readTodos = () => tool<Page>(captain, "list_todos", { issue });
        const added = await tool<{ items: Receipt[] }>(captain, "add_todos", { issue, ...input });
        expect(added.items).toEqual(
          input.items.map((_, position) => ({
            id: expect.any(String),
            issueId: issue,
            version: 1,
            done: false,
            position,
          })),
        );
        expect((await readTodos()).items).toMatchObject(
          added.items.map((row, position) => ({
            ...row,
            ...input.items[position],
            position,
            relayedCrew: author,
            updatedRelayedCrew: null,
          })),
        );
        const [first, second, third] = added.items;
        const todoId = first!.id;
        const edit = { version: 1, done: true, relayedCrew: reviewer };
        const saved = await request<Item>(captain, "PATCH", path + "/" + todoId, edit);
        expect(saved).toMatchObject({
          relayedCrew: author,
          updatedRelayedCrew: reviewer,
          version: 2,
          done: true,
        });
        expect(saved.doneBy?.userId).toBe(saved.createdBy.userId);
        expect(
          await tool(captain, "update_todo", {
            issue,
            todoId,
            done: true,
            version: 2,
            relayedCrew: author,
          }),
        ).toMatchObject({ id: todoId, version: 2, done: true });
        expect((await readTodos()).items[0]).toEqual(saved);
        const todoIds = [todoId, third!.id, second!.id];
        const order = await tool<{ items: Receipt[] }>(captain, "reorder_todos", {
          issue,
          todoIds,
          relayedCrew: author,
        });
        expect(order.items.map(({ id }) => id)).toEqual(todoIds);
        for (const row of order.items) expect(row).not.toHaveProperty("text");
        const ordered = (await readTodos()).items;
        expect(ordered[0]).toEqual(saved);
        for (const row of ordered.slice(1)) expect(row.updatedRelayedCrew).toEqual(author);
        const reopened = await tool<Receipt>(admin, "update_todo", {
          issue,
          todoId,
          done: false,
          version: 2,
        });
        expect(reopened).toMatchObject({ id: todoId, version: 3, done: false });
        expect(reopened).not.toHaveProperty("text");
        expect((await readTodos()).items[0]).toMatchObject({
          relayedCrew: author,
          updatedRelayedCrew: null,
          doneBy: null,
        });
        const removal = { issue, todoId, version: 3, relayedCrew: reviewer };
        expect(await tool(admin, "delete_todo", removal, true)).toMatchObject({ status: 400 });
        expect(await tool(captain, "delete_todo", removal)).toEqual(reopened);
        const remaining = await request<Page>(admin, "GET", path);
        expect(remaining.items).toEqual(ordered.slice(1));
        const activity = await request<{ items: { kind: string; data: unknown }[] }>(
          admin,
          "GET",
          "/api/v1/issues/" + issue + "/activity",
        );
        for (const [kind, relayedCrew] of [
          ["item.created", author],
          ["item.completed", reviewer],
          ["item.moved", author],
          ["item.removed", reviewer],
        ] as const) {
          expect(activity.items.find((row) => row.kind === kind)?.data).toMatchObject({
            relayedCrew,
          });
        }
      } finally {
        await api.close();
      }
    },
    60_000,
  );
}
