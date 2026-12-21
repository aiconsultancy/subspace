import { sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { mentionPeople } from "../../mentions";
import { lockInitiativeWrites } from "../../organisation-lock";
import { cursorTime } from "../../paging";
import { recordAuditPostgres } from "../audit/postgres";
import { callerRecheckPostgres } from "../people/postgres";
import { rowData } from "../decision-reads/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import type { CommentStore } from "./policy";
import { commentCreatedAt, decisionCommentStatements, type RawCommentRow } from "./query";

type Db = (typeof Database)["Service"];

function postgresStore(db: Db, member: Member): CommentStore {
  const authorisation = postgresInitiativeAuthorisation(db);
  return {
    authorisation,
    recheck: callerRecheckPostgres(db),
    decision: (reference) =>
      Effect.gen(function* () {
        const policy = yield* authorisation.scoped(member);
        const [row] = yield* rowData(db, member, reference, undefined, policy);
        return row;
      }),
    ...decisionCommentStatements(
      (statement) => db.execute<RawCommentRow>(statement).pipe(Effect.map(({ rows }) => rows)),
      (statement) => db.execute(statement).pipe(Effect.asVoid),
      {
        position: cursorTime(commentCreatedAt),
        anchorTime: (anchor) => sql`cast(${anchor.time} as timestamptz)`,
        now: sql`now()`,
      },
    ),
    // A service identity looks up no one: mentions would name people outside its project.
    mentionPeople: (ids) => (member.service ? Effect.succeed([]) : mentionPeople(db, member, ids)),
    audit: (fields) => recordAuditPostgres(db, member, fields).pipe(Effect.asVoid),
  };
}

export function readDecisionCommentsPostgres<A, E>(
  db: Db,
  member: Member,
  work: (store: CommentStore) => Effect.Effect<A, E>,
) {
  return db.transaction((tx) => work(postgresStore(tx, member)), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export function writeDecisionCommentsPostgres<A, E>(
  db: Db,
  member: Member,
  work: (store: CommentStore, actor: Member) => Effect.Effect<A, E>,
) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* lockInitiativeWrites(tx, member.organisationId);
      const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
      return yield* work(postgresStore(tx, actor), actor);
    }),
  );
}
