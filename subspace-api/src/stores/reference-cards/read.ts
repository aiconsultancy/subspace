import type { SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { onBackend } from "../../db/selected";
import { sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import * as postgres from "../../schema";
import type { UploadRow } from "../chat-uploads/contract";
import { postgresRows, sqliteRows, type ReadRows } from "../fleet-reads/queries";
import type { InitiativePolicy } from "../initiative-access/policy";
import { postgresInitiativeAuthorisation, readableProjectIds } from "../initiative-access/postgres";
import {
  readableProjectIdsSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { referenceCardQueries } from "./queries";

/** Distinct keys to read, in the stored case. */
export type ReferenceKeys = { readonly uploads: readonly string[] };

type Query<A> = Effect.Effect<A, EffectDrizzleQueryError>;

type Engine = {
  readonly policy: InitiativePolicy | null;
  readonly rows: ReadRows;
  readonly queries: ReturnType<typeof referenceCardQueries>;
  readonly uploads: (where: SQL | undefined) => Query<readonly UploadRow[]>;
};

/** The uploads by client ID, with what their access rule asks. */
function uploadFacts({ policy, rows, queries, uploads }: Engine, ids: readonly string[]) {
  return Effect.gen(function* () {
    const found = ids.length ? yield* uploads(queries.uploads(ids)) : [];
    const sources = [...new Set(found.flatMap((row) => row.sourceIssueId ?? []))];
    const readable = sources.length
      ? yield* rows<{ id: string }>(queries.readableIssues(sources))
      : [];
    return {
      byClientId: new Map(found.map((row) => [row.clientId, row])),
      readableIssues: new Map(readable.map((issue) => [issue.id, issue])),
      scoped: policy !== null,
    };
  });
}

function cardsWith(engine: Engine, keys: ReferenceKeys) {
  return Effect.gen(function* () {
    return { uploads: yield* uploadFacts(engine, keys.uploads) };
  });
}

const noCards: Effect.Success<ReturnType<typeof cardsWith>> = {
  uploads: { byClientId: new Map(), readableIssues: new Map(), scoped: false },
};

/**
 * Reads what reference tiles show, in one snapshot and a number of statements that does not grow
 * with the number of references.
 */
export const readReferenceCards = (member: Member, keys: ReferenceKeys) => {
  if (!Object.values(keys).some(({ length }) => length > 0)) return Effect.succeed(noCards);
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* postgresInitiativeAuthorisation(tx).scoped(member);
            const projects = policy && readableProjectIds(member, policy);
            return yield* cardsWith(
              {
                policy,
                rows: postgresRows(tx),
                queries: referenceCardQueries(postgres, member.organisationId, projects),
                uploads: (where) => tx.select().from(postgres.uploads).where(where),
              },
              keys,
            );
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          Effect.gen(function* () {
            const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
            const projects = policy && readableProjectIdsSqlite(member, policy);
            return yield* cardsWith(
              {
                policy,
                rows: sqliteRows(tx),
                queries: referenceCardQueries(sqlite, member.organisationId, projects),
                uploads: (where) => tx.select().from(sqlite.uploads).where(where),
              },
              keys,
            );
          }),
        ),
      ),
  });
};
