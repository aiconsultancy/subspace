import { and, eq, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import { decisionOutcomes, epochMilliseconds } from "../../db/sqlite-schema";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";

export function queueDecisionOutcomeSqlite(
  tx: SqliteIssueTransaction,
  org: string,
  id: string,
  status: "proposed" | "accepted" | "rejected",
) {
  if (status === "proposed") {
    return tx
      .delete(decisionOutcomes)
      .where(
        and(
          eq(decisionOutcomes.organisationId, org),
          eq(decisionOutcomes.decisionId, id),
          isNull(decisionOutcomes.deliveredAt),
        ),
      )
      .pipe(Effect.asVoid);
  }

  return tx
    .run(sql`
    insert into decision_outcomes (organisation_id, decision_id, fleet_id, recorded_by_id,
      recorded_by_rank, status, version)
    select d.organisation_id, d.id, u.agent_fleet_id, u.id, u.agent_rank, d.status, d.version
    from project_decisions d join users u
      on u.organisation_id = d.organisation_id and u.id = d.recorded_by_id
    where d.organisation_id = ${org} and d.id = ${id}
      and u.active and u.agent_rank in ('captain', 'rearAdmiral') and u.agent_fleet_id is not null
    on conflict (organisation_id, decision_id) do update set
      fleet_id = excluded.fleet_id,
      recorded_by_id = excluded.recorded_by_id,
      recorded_by_rank = excluded.recorded_by_rank,
      status = excluded.status,
      version = excluded.version,
      created_at = ${epochMilliseconds},
      delivered_at = null
  `)
    .pipe(Effect.asVoid);
}
