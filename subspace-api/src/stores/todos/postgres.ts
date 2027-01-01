import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { todos } from "../../schema";
import { appendPostgresIssueActivities } from "../issue-activity/postgres";
import { issueScopeWritesPostgres } from "../issue-scope/postgres";
import type { TodoStore } from "./contract";
import {
  removeTodoStatement,
  placeTodosStatement,
  shiftTodoPositionsStatement,
  todoIssueScope,
  todoRowScope,
} from "./query";

type Db = (typeof Database)["Service"];

/** The PostgreSQL todo statements. The caller's transaction supplies the locks and its snapshot. */
export function postgresTodoStore(db: Db): TodoStore {
  return {
    ...issueScopeWritesPostgres(db),
    recordActivities: (activities) => appendPostgresIssueActivities(db, activities),
    rows: (organisationId, issueId) =>
      db
        .select()
        .from(todos)
        .where(todoIssueScope(todos, organisationId, issueId))
        .orderBy(todos.position),
    row: (organisationId, issueId, todoId) =>
      db
        .select()
        .from(todos)
        .where(todoRowScope(todos, organisationId, issueId, todoId))
        .pipe(Effect.map(([row]) => row)),
    insert: (organisationId, issueId, createdById, entries) =>
      db
        .insert(todos)
        .values(
          entries.map((entry) => ({
            organisationId,
            issueId,
            createdById,
            ...entry,
          })),
        )
        .returning(),
    update: (organisationId, issueId, todoId, change) =>
      db
        .update(todos)
        .set({
          text: change.text,
          ...(change.completion
            ? { doneAt: change.completion.doneAt, doneById: change.completion.doneById }
            : {}),
          version: change.version,
          updatedById: change.updatedById,
          updatedRelayedCrew: change.updatedRelayedCrew,
          updatedAt: sql`now()`,
        })
        .where(todoRowScope(todos, organisationId, issueId, todoId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, issueId, todoId) =>
      db
        .execute(removeTodoStatement(todos, organisationId, issueId, todoId), "objects")
        .pipe(Effect.asVoid),
    shiftPositions: (organisationId, issueId) =>
      db
        .execute(shiftTodoPositionsStatement(todos, organisationId, issueId), "objects")
        .pipe(Effect.asVoid),
    place: (organisationId, issueId, placements, member) =>
      db
        .execute(
          placeTodosStatement(todos, organisationId, issueId, placements, member, sql`now()`),
          "objects",
        )
        .pipe(Effect.asVoid),
  };
}
