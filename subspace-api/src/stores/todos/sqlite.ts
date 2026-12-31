import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
} from "../issue-activity/sqlite";
import { issueScopeReadsSqlite, issueScopeWritesSqlite } from "../issue-scope/sqlite";
import type { TodoReadStore, TodoStore } from "./contract";
import { addTodos, editTodo, listTodos, reorderTodos, type TodoAdd, type TodoEdit } from "./policy";
import {
  removeTodoStatement,
  placeTodosStatement,
  shiftTodoPositionsStatement,
  todoIssueScope,
  todoRowScope,
} from "./query";

/** The reads a todo list and every write's preconditions make, inside the caller's transaction. */
export function sqliteTodoReadStore(tx: SqliteIssueTransaction): TodoReadStore {
  return {
    ...issueScopeReadsSqlite(tx),
    rows: (organisationId, issueId) =>
      tx
        .select()
        .from(sqlite.todos)
        .where(todoIssueScope(sqlite.todos, organisationId, issueId))
        .orderBy(sqlite.todos.position),
  };
}

/** The todo writes and their activity, inside one SQLite write transaction. */
export function sqliteTodoStore(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
): TodoStore {
  return {
    ...sqliteTodoReadStore(tx),
    ...issueScopeWritesSqlite(tx, append),
    recordActivities: append.many,
    row: (organisationId, issueId, todoId) =>
      tx
        .select()
        .from(sqlite.todos)
        .where(todoRowScope(sqlite.todos, organisationId, issueId, todoId))
        .pipe(Effect.map(([row]) => row)),
    insert: (organisationId, issueId, createdById, entries) =>
      tx
        .insert(sqlite.todos)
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
      tx
        .update(sqlite.todos)
        .set({
          text: change.text,
          ...(change.completion
            ? { doneAt: change.completion.doneAt, doneById: change.completion.doneById }
            : {}),
          version: change.version,
          updatedById: change.updatedById,
          updatedRelayedCrew: change.updatedRelayedCrew,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(todoRowScope(sqlite.todos, organisationId, issueId, todoId))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, issueId, todoId) =>
      tx
        .run(removeTodoStatement(sqlite.todos, organisationId, issueId, todoId))
        .pipe(Effect.asVoid),
    shiftPositions: (organisationId, issueId) =>
      tx
        .run(shiftTodoPositionsStatement(sqlite.todos, organisationId, issueId))
        .pipe(Effect.asVoid),
    place: (organisationId, issueId, placements, member) =>
      tx
        .run(
          placeTodosStatement(
            sqlite.todos,
            organisationId,
            issueId,
            placements,
            member,
            sqlite.epochMilliseconds,
          ),
        )
        .pipe(Effect.asVoid),
  };
}

export function listTodosSqlite(db: SqliteDatabase, member: Member, reference: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) => listTodos(sqliteTodoReadStore(tx), member, reference)),
  );
}

export function addTodosSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  input: TodoAdd,
) {
  return activity.withIssueActivity((tx, append) =>
    addTodos(sqliteTodoStore(tx, append), member, reference, input),
  );
}

export function editTodoSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  todoId: string,
  input: TodoEdit,
  remove = false,
) {
  return activity.withIssueActivity((tx, append) =>
    editTodo(sqliteTodoStore(tx, append), member, reference, todoId, input, remove),
  );
}

export function reorderTodosSqlite(
  activity: SqliteIssueActivity,
  member: Member,
  reference: string,
  todoIds: readonly string[],
) {
  return activity.withIssueActivity((tx, append) =>
    reorderTodos(sqliteTodoStore(tx, append), member, reference, todoIds),
  );
}
