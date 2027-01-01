import { and, eq, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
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

export const placeTodosStatement = (
  todos: Todos,
  org: string,
  issue: string,
  placements: readonly TodoPlacement[],
  member: Pick<Member, "id" | "relayedCrew">,
  clock: SQL,
) => sql`
  with positions(id, position, moved) as (
    values ${sql.join(
      placements.map(
        ({ todoId, position, moved }) =>
          sql`(${todoId}, cast(${position} as integer), cast(${Number(moved)} as integer))`,
      ),
      sql`, `,
    )}
  )
  update ${todos} set
    position = positions.position,
    version = ${todos.version} + positions.moved,
    updated_by_id = case when positions.moved = 1 then ${member.id} else ${todos.updatedById} end,
    updated_relayed_crew = case when positions.moved = 1
      then ${sql.param(member.relayedCrew ?? null, todos.updatedRelayedCrew)}
      else ${todos.updatedRelayedCrew} end,
    updated_at = case when positions.moved = 1 then ${clock} else ${todos.updatedAt} end
  from positions
  where ${todoIssueScope(todos, org, issue)} and cast(${todos.id} as text) = positions.id
`;
