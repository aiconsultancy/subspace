import type * as postgres from "../../schema";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import { sqliteReadSnapshot } from "../../db/sqlite";
import { lockInitiativeWrites } from "../../organisation-lock";
import { linksPostgres, linksSqlite } from "../chat-links/store";
import { postgresRows, sqliteRows } from "../fleet-reads/queries";
import { projectRosterEditsPostgres } from "../project-members/postgres";
import { projectRosterEditsSqlite } from "../project-members/sqlite";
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

export type ChatSnapshot = {
  rows: Store["rows"];
  roster: Store["questions"]["roster"];
  links: Pick<Store["links"], "verify">;
};

// Read the route, live account and project in one snapshot without blocking writers.
export function snapshot<A, E>(work: (store: ChatSnapshot) => Effect.Effect<A, E>) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          work({
            rows: postgresRows(tx),
            roster: projectRosterEditsPostgres(tx, false),
            links: linksPostgres(tx),
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          work({
            rows: sqliteRows(tx),
            roster: projectRosterEditsSqlite(tx, Effect.void),
            links: linksSqlite(tx),
          }),
        ),
      ),
  });
}
