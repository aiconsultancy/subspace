import { and, desc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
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

type SqliteTransaction = Pick<SqliteDatabase, "all" | "select" | "update">;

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
        answerNotes: decisions.answerNotes,
        recordedByUserId: decisionOutcomes.recordedById,
        status: decisionOutcomes.status,
        createdAt: decisionOutcomes.createdAt,
      })
      .from(decisionOutcomes)
      .innerJoin(
        decisions,
        and(
          eq(decisions.organisationId, decisionOutcomes.organisationId),
          eq(decisions.id, decisionOutcomes.decisionId),
        ),
      )
      .innerJoin(
        users,
        and(
          eq(users.organisationId, decisionOutcomes.organisationId),
          eq(users.id, decisionOutcomes.recordedById),
          eq(users.agentFleetId, decisionOutcomes.fleetId),
        ),
      )
      .where(
        and(
          eq(decisionOutcomes.organisationId, member.organisationId),
          eq(decisionOutcomes.fleetId, fleetId),
          policy
            ? inArray(decisions.projectId, readableProjectIdsSqlite(db, member, policy))
            : undefined,
          eq(decisionOutcomes.recordedByRank, "captain"),
          eq(users.active, true),
          eq(users.agentRank, "captain"),
          isNull(decisionOutcomes.deliveredAt),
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
      .orderBy(desc(decisionOutcomes.createdAt), desc(decisionOutcomes.decisionId))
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
  { fleetId, id, policy }: OutcomeAcknowledgement,
) {
  const readable = policy
    ? db
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            eq(decisions.organisationId, member.organisationId),
            inArray(decisions.projectId, readableProjectIdsSqlite(db, member, policy)),
          ),
        )
    : undefined;
  return db
    .update(decisionOutcomes)
    .set({ deliveredAt: sql`coalesce(${decisionOutcomes.deliveredAt}, ${epochMilliseconds})` })
    .where(
      and(
        eq(decisionOutcomes.organisationId, member.organisationId),
        eq(decisionOutcomes.fleetId, fleetId),
        eq(decisionOutcomes.decisionId, id.toLowerCase()),
        readable ? inArray(decisionOutcomes.decisionId, readable) : undefined,
        eq(decisionOutcomes.recordedByRank, "captain"),
      ),
    )
    .returning({ id: decisionOutcomes.decisionId })
    .pipe(Effect.map((rows) => rows.length > 0));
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
