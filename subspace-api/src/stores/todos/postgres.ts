import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issues, todos, users } from "../../schema";
import { lockOrganisation } from "../../organisation-lock";
import { appendPostgresIssueActivity, touchIssuePostgres } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { TodoStore } from "./contract";
import {
  removeTodoStatement,
  shiftTodoPositionsStatement,
  todoIssueScope,
  todoPlacementValues,
  todoRowScope,
} from "./query";

type Db = (typeof Database)["Service"];

/** The PostgreSQL todo statements. The caller's transaction supplies the locks and its snapshot. */
export function postgresTodoStore(db: Db): TodoStore {
  return {
    ...projectAccessPostgres(db),
    lockIssues: (organisationId) =>
      lockOrganisation(db, organisationId, "update").pipe(Effect.asVoid),
    issueByReference: (organisationId, reference) =>
      lookupIssuePostgres(db, organisationId, reference),
    rows: (organisationId, issueId) =>
      db
        .select()
        .from(todos)
        .where(todoIssueScope(todos, organisationId, issueId))
        .orderBy(todos.position),
    profiles: (organisationId, userIds) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, organisationId), inArray(users.id, [...userIds]))),
    lockIssue: (organisationId, resolved) =>
      db
        .select()
        .from(issues)
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, resolved.id)))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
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
      db
        .update(todos)
        .set({
          text: change.text,
          ...(change.completion
            ? { doneAt: change.completion.doneAt, doneById: change.completion.doneById }
            : {}),
          version: change.version,
          updatedById: change.updatedById,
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
    place: (organisationId, issueId, placement) =>
      db
        .update(todos)
        .set(todoPlacementValues(todos, placement, sql`now()`))
        .where(todoRowScope(todos, organisationId, issueId, placement.todoId))
        .pipe(Effect.asVoid),
    touchIssue: (organisationId, issueId) => touchIssuePostgres(db, organisationId, issueId),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
  };
}
