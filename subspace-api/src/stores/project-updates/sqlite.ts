import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordAuditSqlite } from "../audit/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { ProjectUpdateStore } from "./contract";
import {
  changeProjectUpdateWith,
  listProjectUpdatesWith,
  type ProjectUpdateListQuery,
  type ProjectUpdateWrite,
} from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const scope = (organisationId: string, projectId: string, id?: string) =>
  and(
    eq(sqlite.projectUpdates.organisationId, canonical(organisationId)),
    eq(sqlite.projectUpdates.projectId, canonical(projectId)),
    id ? eq(sqlite.projectUpdates.id, canonical(id)) : undefined,
  );

export function projectUpdatesSqlite(tx: SqliteTransaction): ProjectUpdateStore {
  return {
    ...projectAccessSqlite(tx),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectSqlite(tx, canonical(organisation), reference, policy),
    updates: (organisationId, projectId) =>
      tx
        .select({ row: sqlite.projectUpdates, author: sqlite.users })
        .from(sqlite.projectUpdates)
        .innerJoin(
          sqlite.users,
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.id, sqlite.projectUpdates.authorId),
          ),
        )
        .where(scope(organisationId, projectId)),
    mentionPeople: (member, ids) => mentionPeopleSqlite(tx, canonical(member.organisationId), ids),
    insert: (organisationId, projectId, authorId, fields) =>
      tx
        .insert(sqlite.projectUpdates)
        .values({
          organisationId: canonical(organisationId),
          projectId: canonical(projectId),
          authorId: canonical(authorId),
          body: fields.body,
          health: fields.health,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    save: (organisationId, projectId, id, change) =>
      tx
        .update(sqlite.projectUpdates)
        .set({
          body: change.body,
          health: change.health,
          version: change.version,
          updatedAt: sqlite.epochMilliseconds,
          editedAt: sqlite.epochMilliseconds,
        })
        .where(scope(organisationId, projectId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, projectId, id) =>
      tx
        .delete(sqlite.projectUpdates)
        .where(scope(organisationId, projectId, id))
        .pipe(Effect.asVoid),
    setProjectHealth: (organisationId, projectId, health) =>
      tx
        .update(sqlite.projects)
        .set({ health })
        .where(
          and(
            eq(sqlite.projects.organisationId, canonical(organisationId)),
            eq(sqlite.projects.id, canonical(projectId)),
          ),
        )
        .pipe(Effect.asVoid),
    audit: (member, fields) => recordAuditSqlite(tx, member, fields),
  };
}

export function listProjectUpdatesSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: ProjectUpdateListQuery,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      listProjectUpdatesWith(projectUpdatesSqlite(tx), member, reference, query),
    ),
  );
}

// Writable connections begin transactions with BEGIN IMMEDIATE, the write lock the policy relies on.
export function changeProjectUpdateSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  input: ProjectUpdateWrite,
) {
  return db.transaction((tx) =>
    changeProjectUpdateWith(projectUpdatesSqlite(tx), member, reference, input),
  );
}
