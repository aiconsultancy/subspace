import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot } from "../../db/sqlite";
import { epochMilliseconds } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { recordDecisionActivitySqlite } from "../decision-activity/sqlite";
import { rowDataSqlite } from "../decision-reads/sqlite";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import type {
  IssueActivityPublisher,
  SqliteIssueActivity,
  SqliteIssueTransaction,
} from "../issue-activity/sqlite";
import { mentionPeopleSqlite } from "../mention-people/sqlite";
import { callerRecheckSqlite } from "../people/sqlite";
import type { CommentStore } from "./policy";
import { decisionCommentStatements, type RawCommentRow } from "./query";

function sqliteStore(
  db: SqliteIssueTransaction,
  member: Member,
  publishAfterCommit: IssueActivityPublisher,
): CommentStore {
  const authorisation = sqliteInitiativeAuthorisation(db);
  return {
    authorisation,
    recheck: callerRecheckSqlite(db),
    decision: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* rowDataSqlite(db, member, reference, undefined, policy);
        return row;
      }),
    ...decisionCommentStatements(
      (statement) => db.all<RawCommentRow>(statement),
      (statement) => db.run(statement).pipe(Effect.asVoid),
      {
        position: sql`null`,
        anchorTime: (anchor) => sql`${anchor.timeMs}`,
        now: epochMilliseconds,
      },
    ),
    // A service identity looks up no one: mentions would name people outside its project.
    mentionPeople: (ids) =>
      member.service ? Effect.succeed([]) : mentionPeopleSqlite(db, member.organisationId, ids),
    audit: (fields) => recordDecisionActivitySqlite(db, member, fields, publishAfterCommit),
  };
}

export function readDecisionCommentsSqlite<A, E>(
  { db, publishAfterCommit }: SqliteIssueActivity,
  member: Member,
  work: (store: CommentStore) => Effect.Effect<A, E>,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) => work(sqliteStore(tx, member, publishAfterCommit))),
  );
}

export function writeDecisionCommentsSqlite<A, E>(
  { db, publishAfterCommit }: SqliteIssueActivity,
  member: Member,
  work: (store: CommentStore, actor: Member) => Effect.Effect<A, E>,
) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const actor = yield* sqliteInitiativeAuthorisation(tx).currentActor(member);
      return yield* work(sqliteStore(tx, actor, publishAfterCommit), actor);
    }),
  );
}
