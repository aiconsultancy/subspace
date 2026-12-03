import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import {
  type SqliteIssueTransaction,
  type AppendSqliteIssueActivity,
  type SqliteIssueActivity,
  touchIssueSqlite,
} from "../issue-activity/sqlite";
import { lookupIssueSqlite } from "../issue-lookup/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { TodoReadStore, TodoStore } from "./contract";
import { addTodos, editTodo, listTodos, reorderTodos, type TodoAdd, type TodoEdit } from "./policy";

const scope = (organisationId: string, issueId: string) =>
  and(eq(sqlite.todos.organisationId, organisationId), eq(sqlite.todos.issueId, issueId));

/** The reads a todo list and every write's preconditions make, inside the caller's transaction. */
export function sqliteTodoReadStore(tx: SqliteIssueTransaction): TodoReadStore {
  return {
    ...projectAccessSqlite(tx),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectSqlite(tx, organisationId, reference, policy),
    issueByReference: (organisationId, reference) =>
      lookupIssueSqlite(tx, organisationId, reference),
    rows: (organisationId, issueId) =>
      tx
        .select()
        .from(sqlite.todos)
        .where(scope(organisationId, issueId))
        .orderBy(sqlite.todos.position),
    profiles: (organisationId, userIds) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            inArray(sqlite.users.id, [...userIds]),
          ),
        ),
  };
}

/**
 * The todo writes and their activity, inside one SQLite write transaction. Activity goes through
 * `append`, which records the audit, inbox and live rows in that transaction and publishes after
 * it commits.
 */
export function sqliteTodoStore(
  tx: SqliteIssueTransaction,
  append: AppendSqliteIssueActivity,
): TodoStore {
  return {
    ...sqliteTodoReadStore(tx),
    // BEGIN IMMEDIATE holds the write lock for the whole transaction, so the issue needs no row lock.
    lockIssues: () => Effect.void,
    lockIssue: (organisationId, issueId) =>
      tx
        .select()
        .from(sqlite.issues)
        .where(and(eq(sqlite.issues.organisationId, organisationId), eq(sqlite.issues.id, issueId)))
        .pipe(Effect.map(([row]) => row)),
    row: (organisationId, issueId, todoId) =>
      tx
        .select()
        .from(sqlite.todos)
        .where(and(scope(organisationId, issueId), eq(sqlite.todos.id, todoId)))
        .pipe(Effect.map(([row]) => row)),
    insert: (organisationId, issueId, createdById, entries) =>
      tx
        .insert(sqlite.todos)
        .values(
          entries.map(({ text, position }) => ({
            organisationId,
            issueId,
            createdById,
            text,
            position,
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
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(and(scope(organisationId, issueId), eq(sqlite.todos.id, todoId)))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, issueId, todoId) =>
      tx
        .delete(sqlite.todos)
        .where(and(scope(organisationId, issueId), eq(sqlite.todos.id, todoId)))
        .pipe(Effect.asVoid),
    shiftPositions: (organisationId, issueId) =>
      tx
        .update(sqlite.todos)
        .set({ position: sql`-${sqlite.todos.position} - 1` })
        .where(scope(organisationId, issueId))
        .pipe(Effect.asVoid),
    place: (organisationId, issueId, placement) =>
      tx
        .update(sqlite.todos)
        .set({
          position: placement.position,
          ...(placement.changedById
            ? {
                version: sql`${sqlite.todos.version} + 1`,
                updatedById: placement.changedById,
                updatedAt: sqlite.epochMilliseconds,
              }
            : {}),
        })
        .where(and(scope(organisationId, issueId), eq(sqlite.todos.id, placement.todoId)))
        .pipe(Effect.asVoid),
    touchIssue: (organisationId, issueId) => touchIssueSqlite(tx, organisationId, issueId),
    recordActivity: (activity) => append(activity).pipe(Effect.asVoid),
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
