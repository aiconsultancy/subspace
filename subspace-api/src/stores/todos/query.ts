import { and, eq, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { TodoPlacement } from "./contract";

type Todos = typeof postgres.todos | typeof sqlite.todos;

export function todoIssueScope(todos: Todos, organisationId: string, issueId: string) {
  return and(eq(todos.organisationId, organisationId), eq(todos.issueId, issueId));
}

export function todoRowScope(
  todos: Todos,
  organisationId: string,
  issueId: string,
  todoId: string,
) {
  return and(todoIssueScope(todos, organisationId, issueId), eq(todos.id, todoId));
}

export const removeTodoStatement = (todos: Todos, org: string, issue: string, id: string) =>
  sql`delete from ${todos} where ${todoRowScope(todos, org, issue, id)}`;

export const shiftTodoPositionsStatement = (todos: Todos, org: string, issue: string) =>
  sql`update ${todos} set ${sql.identifier(todos.position.name)} = -${todos.position} - 1
      where ${todoIssueScope(todos, org, issue)}`;

export function todoPlacementValues(todos: Todos, placement: TodoPlacement, clock: SQL) {
  const { position, changedById } = placement;
  return changedById
    ? {
        position,
        version: sql`${todos.version} + 1`,
        updatedById: changedById,
        updatedRelayedCrew: placement.updatedRelayedCrew,
        updatedAt: clock,
      }
    : { position };
}
