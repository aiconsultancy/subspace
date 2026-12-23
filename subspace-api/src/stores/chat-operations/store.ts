import type * as postgres from "../../schema";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import { lockInitiativeWrites } from "../../organisation-lock";
import { operationsPostgres } from "./postgres";
import { operationsSqlite } from "./sqlite";

export type Admission = typeof postgres.projectChatAdmissions.$inferSelect;
export type Store = ReturnType<typeof operationsPostgres>;

export function transaction<A, E, R>(org: string, work: (store: Store) => Effect.Effect<A, E, R>) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.andThen(lockInitiativeWrites(tx, org), work(operationsPostgres(tx, org))),
      ),
    sqlite: (activity) =>
      activity.withIssueActivity((tx, append) =>
        work(operationsSqlite(tx, org, append, activity.publishAfterCommit)),
      ),
  });
}
