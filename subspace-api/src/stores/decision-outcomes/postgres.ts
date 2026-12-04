import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import type { Member } from "../../identity";
import { readableProjectIds } from "../../initiative-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { cursorTime } from "../../paging";
import { decisionOutcomes, decisions, users } from "../../schema";
import { decisionApprovalReadsPostgres } from "../decision-access/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import type { DecisionOutcomeStore, OutcomeAcknowledgement, OutcomeSelection } from "./policy";
import { decisionOutcomeQuery } from "./query";

type Db = (typeof Database)["Service"];
const selection = decisionOutcomeQuery({ decisionOutcomes, decisions, users });

/**
 * Selects one fleet's pending captain outcomes, newest first, after an optional position. The
 * cursor position keeps PostgreSQL's microseconds. A pinned scope filters before the limit.
 */
function selectDecisionOutcomesPostgres(db: Db, member: Member, query: OutcomeSelection) {
  const { anchor, policy } = query;
  return db
    .select({
      id: decisionOutcomes.decisionId,
      identifier: decisions.identifier,
      choices: decisions.choices,
      selectedOptionId: decisions.selectedOptionId,
      answerNotes: decisions.answerNotes,
      recordedByUserId: decisionOutcomes.recordedById,
      status: decisionOutcomes.status,
      createdAt: decisionOutcomes.createdAt,
      cursorTime: cursorTime(decisionOutcomes.createdAt),
    })
    .from(decisionOutcomes)
    .innerJoin(decisions, selection.decisionJoin)
    .innerJoin(users, selection.captainJoin)
    .where(
      and(
        selection.pending(member.organisationId, query.fleetId),
        policy ? inArray(decisions.projectId, readableProjectIds(member, policy)) : undefined,
        anchor
          ? sql`(${decisionOutcomes.createdAt}, ${decisionOutcomes.decisionId}) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(...selection.order)
    .limit(query.limit + 1);
}

/** Stamps the outcome delivered by the database clock, keeping its first delivery time. */
function acknowledgeDecisionOutcomePostgres(
  db: Db,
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
            inArray(decisions.projectId, readableProjectIds(member, policy)),
          ),
        )
    : undefined;
  return db
    .update(decisionOutcomes)
    .set({ deliveredAt: sql`coalesce(${decisionOutcomes.deliveredAt}, now())` })
    .where(
      and(
        eq(decisionOutcomes.organisationId, member.organisationId),
        eq(decisionOutcomes.fleetId, fleetId),
        eq(decisionOutcomes.decisionId, id),
        readable ? inArray(decisionOutcomes.decisionId, readable) : undefined,
        eq(decisionOutcomes.recordedByRank, "captain"),
      ),
    )
    .returning({ id: decisionOutcomes.decisionId })
    .pipe(Effect.map((rows) => rows.length > 0));
}

export function decisionOutcomeStorePostgres(db: Db, member: Member): DecisionOutcomeStore {
  return {
    access: postgresInitiativeAuthorisation(db),
    approvals: decisionApprovalReadsPostgres(db, member),
    lock: (organisationId) => lockInitiativeWrites(db, organisationId).pipe(Effect.asVoid),
    select: (query) => selectDecisionOutcomesPostgres(db, member, query),
    acknowledge: (query) => acknowledgeDecisionOutcomePostgres(db, member, query),
  };
}
