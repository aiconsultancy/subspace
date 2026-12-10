import { and, eq, isNull } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { users } from "../../schema";
import { getDecisionPostgres } from "../decision-reads/postgres";
import { decisionWritesPostgres } from "../decision-writes/postgres";
import { changeDecisionWith } from "../decision-writes/policy";
import type { SlackDecisionStore } from "./contract";

export function slackDecisionStorePostgres(db: EffectPgDatabase): SlackDecisionStore {
  return {
    linkedMember: (organisationId, userId) =>
      db
        .select()
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.id, userId),
            eq(users.active, true),
            isNull(users.agentRank),
          ),
        )
        .pipe(Effect.map(([member]) => member)),
    decision: (member, reference) =>
      db.transaction((tx) => getDecisionPostgres(tx, member, reference), {
        isolationLevel: "repeatable read",
        accessMode: "read only",
      }),
    answer: (member, decisionId, change) =>
      db.transaction((tx) =>
        changeDecisionWith(decisionWritesPostgres(tx, member), member, decisionId, change, {
          channel: "slack",
        }),
      ),
  };
}
