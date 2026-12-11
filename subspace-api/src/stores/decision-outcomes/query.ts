import { and, desc, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

type OutcomeTables = Pick<
  typeof postgres | typeof sqlite,
  "decisionOutcomes" | "decisions" | "users"
>;

type OutcomeScope = { organisationId: string; fleetId: string; id: string; version?: number };

function acknowledging(
  { decisionOutcomes, decisions }: Pick<OutcomeTables, "decisionOutcomes" | "decisions">,
  scope: OutcomeScope,
  readableProjects?: SQL,
) {
  const readable = readableProjects
    ? sql`(select ${decisions.id} from ${decisions} where ${and(
        eq(decisions.organisationId, scope.organisationId),
        inArray(decisions.projectId, readableProjects),
      )})`
    : undefined;
  return and(
    eq(decisionOutcomes.organisationId, scope.organisationId),
    eq(decisionOutcomes.fleetId, scope.fleetId),
    eq(decisionOutcomes.decisionId, scope.id),
    readable ? inArray(decisionOutcomes.decisionId, readable) : undefined,
    eq(decisionOutcomes.recordedByRank, "captain"),
  );
}

/** Delivery is idempotent and depends on rank at recording, not the captain's current identity. */
export function acknowledgeDecisionOutcomeStatement(
  tables: Pick<OutcomeTables, "decisionOutcomes" | "decisions">,
  scope: OutcomeScope,
  now: SQL,
  readableProjects?: SQL,
) {
  const { decisionOutcomes } = tables;
  return sql`
    update ${decisionOutcomes}
    set ${sql.identifier(decisionOutcomes.deliveredAt.name)} =
      coalesce(${decisionOutcomes.deliveredAt}, ${now})
    where ${and(
      acknowledging(tables, scope, readableProjects),
      scope.version !== undefined ? eq(decisionOutcomes.version, scope.version) : undefined,
    )}
    returning ${decisionOutcomes.version} as version
  `;
}

export function outcomeVersionStatement(
  tables: Pick<OutcomeTables, "decisionOutcomes" | "decisions">,
  scope: OutcomeScope,
  readableProjects?: SQL,
) {
  const { decisionOutcomes } = tables;
  return sql`select ${decisionOutcomes.version} as version from ${decisionOutcomes}
    where ${acknowledging(tables, scope, readableProjects)}`;
}

/** Bind native tables once; projection codecs and cursor precision stay with the caller. */
export function decisionOutcomeQuery({ decisionOutcomes, decisions, users }: OutcomeTables) {
  return {
    hasAnswerNotes: sql<boolean>`${decisions.answerNotes} is not null`.mapWith(Boolean),
    decisionJoin: and(
      eq(decisions.organisationId, decisionOutcomes.organisationId),
      eq(decisions.id, decisionOutcomes.decisionId),
    ),
    captainJoin: and(
      eq(users.organisationId, decisionOutcomes.organisationId),
      eq(users.id, decisionOutcomes.recordedById),
      eq(users.agentFleetId, decisionOutcomes.fleetId),
    ),
    pending: (organisationId: string, fleetId: string) =>
      and(
        eq(decisionOutcomes.organisationId, organisationId),
        eq(decisionOutcomes.fleetId, fleetId),
        eq(decisionOutcomes.recordedByRank, "captain"),
        eq(users.active, true),
        eq(users.agentRank, "captain"),
        isNull(decisionOutcomes.deliveredAt),
      ),
    order: [desc(decisionOutcomes.createdAt), desc(decisionOutcomes.decisionId)],
  };
}
