import { and, eq, inArray, lt, or } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { decisionOutcomes, decisions, epochMilliseconds, users } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { cursorTimeFromDate } from "../../paging";
import { decisionApprovalReadsSqlite } from "../decision-access/sqlite";
import {
  sqliteInitiativeAuthorisation,
  readableProjectIdsSqlite,
} from "../initiative-access/sqlite";
import type { DecisionOutcomeStore, OutcomeAcknowledgement, OutcomeSelection } from "./policy";
import {
  acknowledgeDecisionOutcomeStatement,
  decisionOutcomeQuery,
  outcomeVersionStatement,
} from "./query";

type SqliteTransaction = Pick<SqliteDatabase, "all" | "select">;
const selection = decisionOutcomeQuery({ decisionOutcomes, decisions, users });

/**
 * Selects one fleet's pending captain outcomes, newest first, with milliseconds for the cursor. A
 * pinned scope filters before the limit.
 */
function selectDecisionOutcomesSqlite(
  db: SqliteTransaction,
  member: Member,
  query: OutcomeSelection,
) {
  return Effect.gen(function* () {
    const { fleetId, limit, anchor, policy } = query;
    const after = anchor && {
      createdAt: new Date(anchor.timeMs),
      id: anchor.id.toLowerCase(),
    };
    const rows = yield* db
      .select({
        id: decisionOutcomes.decisionId,
        identifier: decisions.identifier,
        choices: decisions.choices,
        selectedOptionId: decisions.selectedOptionId,
        hasAnswerNotes: selection.hasAnswerNotes,
        recordedByUserId: decisionOutcomes.recordedById,
        status: decisionOutcomes.status,
        version: decisionOutcomes.version,
        createdAt: decisionOutcomes.createdAt,
      })
      .from(decisionOutcomes)
      .innerJoin(decisions, selection.decisionJoin)
      .innerJoin(users, selection.captainJoin)
      .where(
        and(
          selection.pending(member.organisationId, fleetId),
          policy
            ? inArray(decisions.projectId, readableProjectIdsSqlite(member, policy))
            : undefined,
          after &&
            or(
              lt(decisionOutcomes.createdAt, after.createdAt),
              and(
                eq(decisionOutcomes.createdAt, after.createdAt),
                lt(decisionOutcomes.decisionId, after.id),
              ),
            ),
        ),
      )
      .orderBy(...selection.order)
      .limit(limit + 1);
    return rows.map((row) => ({
      ...row,
      cursorTime: cursorTimeFromDate(row.createdAt),
    }));
  });
}

/** Stamps the outcome delivered by the database clock, keeping its first delivery time. */
function acknowledgeDecisionOutcomeSqlite(
  db: SqliteTransaction,
  member: Member,
  { fleetId, id, policy, version }: OutcomeAcknowledgement,
) {
  return Effect.gen(function* () {
    const scope = { organisationId: member.organisationId, fleetId, id: id.toLowerCase(), version };
    const tables = { decisionOutcomes, decisions };
    const readable = policy ? readableProjectIdsSqlite(member, policy) : undefined;
    const rows = yield* db.all<{ version: number }>(
      acknowledgeDecisionOutcomeStatement(tables, scope, epochMilliseconds, readable),
    );
    if (rows[0] || version === undefined) return rows[0]?.version;
    const result = yield* db.all<{ version: number }>(
      outcomeVersionStatement(tables, scope, readable),
    );
    return result[0]?.version;
  });
}

export function decisionOutcomeStoreSqlite(
  db: SqliteTransaction,
  member: Member,
): DecisionOutcomeStore {
  return {
    access: sqliteInitiativeAuthorisation(db),
    approvals: decisionApprovalReadsSqlite(db, member),
    lock: () => Effect.void,
    select: (query) => selectDecisionOutcomesSqlite(db, member, query),
    acknowledge: (query) => acknowledgeDecisionOutcomeSqlite(db, member, query),
  };
}
