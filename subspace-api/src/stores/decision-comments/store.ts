import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { DecisionCommentInput } from "../../decision-comments";
import type { Database } from "../../db";
import { onBackend } from "../../db/selected";
import { sqliteReadSnapshot, type SqliteDatabase } from "../../db/sqlite";
import { epochMilliseconds } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { mentionPeople } from "../../mentions";
import { lockInitiativeWrites } from "../../organisation-lock";
import { recordAuditPostgres } from "../audit/postgres";
import { recordAuditSqlite } from "../audit/sqlite";
import { recordDecisionActivitySqlite } from "../decision-activity/sqlite";
import { rowData } from "../decision-reads/postgres";
import { rowDataSqlite } from "../decision-reads/sqlite";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import {
  type CommentStore,
  type CommentQuery,
  type CommentChange,
  createDecisionCommentWith,
  changeDecisionCommentWith,
  getDecisionCommentWith,
  listDecisionCommentsWith,
} from "./policy";
import type { CommentRow } from "./query";

function postgresStore(db: (typeof Database)["Service"], member: Member): CommentStore {
  const authorisation = postgresInitiativeAuthorisation(db);
  return {
    authorisation,
    decision: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* rowData(db, member, reference, undefined, policy);
        return row;
      }),
    engine: "postgres",
    now: sql`now()`,
    select: (statement) => db.execute<CommentRow>(statement).pipe(Effect.map(({ rows }) => rows)),
    write: (statement) => db.execute(statement).pipe(Effect.asVoid),
    mentionPeople: (ids) => mentionPeople(db, member, ids),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];
function sqliteStore(db: SqliteTransaction, member: Member): CommentStore {
  const authorisation = sqliteInitiativeAuthorisation(db);
  return {
    authorisation,
    decision: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* rowDataSqlite(db, member, reference, undefined, policy);
        return row;
      }),
    engine: "sqlite",
    now: epochMilliseconds,
    select: (statement) => db.all<CommentRow>(statement),
    write: (statement) => db.run(statement).pipe(Effect.asVoid),
    mentionPeople: (ids) => mentionPeopleSqlite(db, member.organisationId, ids),
    audit: (fields) => recordAuditSqlite(db, member, fields).pipe(Effect.asVoid),
  };
}

function read<A, E>(member: Member, work: (store: CommentStore) => Effect.Effect<A, E>) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) => work(postgresStore(tx, member)), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    sqlite: ({ db }) => sqliteReadSnapshot(db.transaction((tx) => work(sqliteStore(tx, member)))),
  });
}

function write<A, E>(
  member: Member,
  work: (store: CommentStore, actor: Member) => Effect.Effect<A, E>,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockInitiativeWrites(tx, member.organisationId);
          const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
          return yield* work(postgresStore(tx, actor), actor);
        }),
      ),
    sqlite: ({ db, publishAfterCommit }) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const actor = yield* sqliteInitiativeAuthorisation(tx).currentActor(member);
          return yield* work(
            {
              ...sqliteStore(tx, actor),
              audit: (fields) =>
                recordDecisionActivitySqlite(tx, actor, fields, publishAfterCommit),
            },
            actor,
          );
        }),
      ),
  });
}

export const listDecisionComments = (
  member: Member,
  reference: string,
  query: CommentQuery,
  root?: string,
) => read(member, (store) => listDecisionCommentsWith(store, member, reference, query, root));

export const getDecisionComment = (member: Member, reference: string, id: string) =>
  read(member, (store) => getDecisionCommentWith(store, member, reference, id));

export const createDecisionComment = (
  member: Member,
  reference: string,
  input: typeof DecisionCommentInput.Type,
) => write(member, (store, actor) => createDecisionCommentWith(store, actor, reference, input));

export const changeDecisionComment = (
  member: Member,
  reference: string,
  id: string,
  change: CommentChange,
) =>
  write(member, (store, actor) => changeDecisionCommentWith(store, actor, reference, id, change));
