import { and, desc, eq, isNull } from "drizzle-orm";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";

type OutcomeTables = Pick<
  typeof postgres | typeof sqlite,
  "decisionOutcomes" | "decisions" | "users"
>;

/** Bind native tables once; projection codecs and cursor precision stay with the caller. */
export function decisionOutcomeQuery({ decisionOutcomes, decisions, users }: OutcomeTables) {
  return {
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
