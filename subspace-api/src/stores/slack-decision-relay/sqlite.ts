import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { getDecisionSqlite } from "../decision-reads/sqlite";
import { relaySlackAnswerWith } from "../decision-writes/policy";
import { decisionWritesSqlite } from "../decision-writes/sqlite";
import type { SqliteIssueActivity } from "../issue-activity/sqlite";
import type { SlackDecisionStore } from "./contract";

// SQLite stores canonical lower-case UUIDs; the relay's configured IDs may arrive in any case.
const canonical = (id: string) => id.toLowerCase();

export function slackDecisionStoreSqlite(activity: SqliteIssueActivity): SlackDecisionStore {
  return {
    linkedMember: (organisationId, userId) =>
      activity.db
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, canonical(organisationId)),
            eq(sqlite.users.id, canonical(userId)),
            eq(sqlite.users.active, true),
            isNull(sqlite.users.agentRank),
          ),
        )
        .pipe(Effect.map(([member]) => member)),
    decision: (member, reference) =>
      sqliteReadSnapshot(activity.db.transaction((tx) => getDecisionSqlite(tx, member, reference))),
    answer: (member, decisionId, change) =>
      activity.withIssueActivity((tx, append) =>
        relaySlackAnswerWith(decisionWritesSqlite(tx, member, append), member, decisionId, change),
      ),
  };
}
