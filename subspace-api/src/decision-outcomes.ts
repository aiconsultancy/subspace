import { Schema } from "effect";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import { Version } from "./initiative-contract";
import type { Member } from "./identity";
import {
  acknowledgeDecisionOutcomeWith,
  listDecisionOutcomesWith,
} from "./stores/decision-outcomes/policy";
import { decisionOutcomeStorePostgres } from "./stores/decision-outcomes/postgres";
import { decisionOutcomeStoreSqlite } from "./stores/decision-outcomes/sqlite";
import { Timestamp, Uuid } from "./validation";

export const DecisionOutcome = Schema.Struct({
  id: Uuid,
  identifier: Schema.String,
  recordedByUserId: Uuid,
  version: Version,
  status: Schema.Literals(["accepted", "rejected"]),
  createdAt: Timestamp,
  designDocument: Schema.optional(Schema.String),
  designRevision: Schema.optional(Schema.Int),
  selectedOptionId: Schema.optional(Schema.String),
  hasAnswerNotes: Schema.Boolean,
  revisionNotes: Schema.optional(Schema.String),
});

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

export function listDecisionOutcomes(
  member: Member,
  fleetId: string,
  query: { limit?: number; cursor?: string },
) {
  return onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          listDecisionOutcomesWith(
            decisionOutcomeStorePostgres(tx, member),
            member,
            fleetId,
            query,
          ),
        readOnly,
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) =>
          listDecisionOutcomesWith(decisionOutcomeStoreSqlite(tx, member), member, fleetId, query),
        ),
      ),
  });
}

export function acknowledgeDecisionOutcome(
  member: Member,
  fleetId: string,
  id: string,
  version?: number,
) {
  return onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        acknowledgeDecisionOutcomeWith(
          decisionOutcomeStorePostgres(tx, member),
          member,
          fleetId,
          id,
          version,
        ),
      ),
    sqlite: ({ db }) =>
      db.transaction((tx) =>
        acknowledgeDecisionOutcomeWith(
          decisionOutcomeStoreSqlite(tx, member),
          member,
          fleetId,
          id,
          version,
        ),
      ),
  });
}
