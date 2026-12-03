import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issues, todos, users } from "../../schema";
import { lockOrganisation } from "../../organisation-lock";
import { appendPostgresIssueActivity } from "../issue-activity/postgres";
import { lookupIssuePostgres } from "../issue-lookup/postgres";
import { projectAccessPostgres } from "../project-access/postgres";
import { lookupProjectPostgres } from "../project-lookup/postgres";
import type { TodoStore } from "./contract";

type Db = (typeof Database)["Service"];

const scope = (organisationId: string, issueId: string) =>
  and(eq(todos.organisationId, organisationId), eq(todos.issueId, issueId));

/** The PostgreSQL todo statements. The caller's transaction supplies the locks and its snapshot. */
export function postgresTodoStore(db: Db): TodoStore {
  return {
    ...projectAccessPostgres(db),
    lockIssues: (organisationId) =>
      lockOrganisation(db, organisationId, "update").pipe(Effect.asVoid),
    issueByReference: (organisationId, reference) =>
      lookupIssuePostgres(db, organisationId, reference),
    rows: (organisationId, issueId) =>
      db.select().from(todos).where(scope(organisationId, issueId)).orderBy(todos.position),
    profiles: (organisationId, userIds) =>
      db
        .select()
        .from(users)
        .where(and(eq(users.organisationId, organisationId), inArray(users.id, [...userIds]))),
    lockIssue: (organisationId, issueId) =>
      db
        .select()
        .from(issues)
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, issueId)))
        .for("update")
        .pipe(Effect.map(([row]) => row)),
    projectLookup: (organisationId, reference, policy) =>
      lookupProjectPostgres(db, organisationId, reference, policy),
    row: (organisationId, issueId, todoId) =>
      db
        .select()
        .from(todos)
        .where(and(scope(organisationId, issueId), eq(todos.id, todoId)))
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
        .where(and(scope(organisationId, issueId), eq(todos.id, todoId)))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, issueId, todoId) =>
      db
        .delete(todos)
        .where(and(scope(organisationId, issueId), eq(todos.id, todoId)))
        .pipe(Effect.asVoid),
    shiftPositions: (organisationId, issueId) =>
      db
        .update(todos)
        .set({ position: sql`-${todos.position} - 1` })
        .where(scope(organisationId, issueId))
        .pipe(Effect.asVoid),
    place: (organisationId, issueId, placement) =>
      db
        .update(todos)
        .set({
          position: placement.position,
          ...(placement.changedById
            ? {
                version: sql`${todos.version} + 1`,
                updatedById: placement.changedById,
                updatedAt: sql`now()`,
              }
            : {}),
        })
        .where(and(scope(organisationId, issueId), eq(todos.id, placement.todoId)))
        .pipe(Effect.asVoid),
    touchIssue: (organisationId, issueId) =>
      db
        .update(issues)
        .set({ lastActivityAt: sql`greatest(${issues.lastActivityAt}, now())` })
        .where(and(eq(issues.organisationId, organisationId), eq(issues.id, issueId)))
        .pipe(Effect.asVoid),
    recordActivity: (activity) => appendPostgresIssueActivity(db, activity).pipe(Effect.asVoid),
  };
}
