import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordAuditSqlite } from "../audit/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { projectAccessSqlite } from "../project-access/sqlite";
import { lookupProjectSqlite } from "../project-lookup/sqlite";
import type { ProjectUpdateStore } from "./contract";
import { projectUpdateEditValues, projectUpdateQueries } from "./query";
import {
  changeProjectUpdateWith,
  listProjectUpdatesWith,
  type ProjectUpdateListQuery,
  type ProjectUpdateWrite,
} from "./policy";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

const query = projectUpdateQueries(sqlite.projectUpdates, sqlite.projects, sqlite.users);

export function projectUpdatesSqlite(tx: SqliteTransaction): ProjectUpdateStore {
  return {
    ...projectAccessSqlite(tx),
    projectLookup: (organisation, reference, policy) =>
      lookupProjectSqlite(tx, organisation, reference, policy),
    updates: (organisationId, projectId, page) => {
      const base = tx
        .select({ row: sqlite.projectUpdates, author: sqlite.users })
        .from(sqlite.projectUpdates)
        .innerJoin(sqlite.users, query.authorJoin(organisationId))
        .where(query.listWhere(organisationId, projectId, page))
        .orderBy(...query.order);
      return page?.limit === undefined ? base : base.limit(page.limit);
    },
    mentionPeople: (member, ids) => mentionPeopleSqlite(tx, member.organisationId, ids),
    insert: (organisationId, projectId, authorId, fields) =>
      tx
        .insert(sqlite.projectUpdates)
        .values({
          organisationId,
          projectId,
          authorId,
          body: fields.body,
          health: fields.health,
        })
        .returning()
        .pipe(Effect.map(([row]) => row)),
    save: (organisationId, projectId, id, change) =>
      tx
        .update(sqlite.projectUpdates)
        .set(projectUpdateEditValues(change, sqlite.epochMilliseconds))
        .where(query.row(organisationId, projectId, id))
        .returning()
        .pipe(Effect.map(([row]) => row)),
    remove: (organisationId, projectId, id) =>
      tx.run(query.remove(organisationId, projectId, id)).pipe(Effect.asVoid),
    setProjectHealth: (organisationId, projectId, health) =>
      tx.run(query.setProjectHealth(organisationId, projectId, health)).pipe(Effect.asVoid),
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
