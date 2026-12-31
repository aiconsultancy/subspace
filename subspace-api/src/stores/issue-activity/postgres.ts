import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { issueActivity, issues } from "../../schema";
import { activityData, type IssueActivity } from "./activity";
import { touchIssueStatement } from "./query";

type PgWriter = Pick<(typeof Database)["Service"], "insert">;

export const touchIssuePostgres = (
  tx: Pick<(typeof Database)["Service"], "execute">,
  organisationId: string,
  issueId: string,
) =>
  tx
    .execute(
      touchIssueStatement(
        issues,
        organisationId,
        issueId,
        sql`greatest(${issues.lastActivityAt}, now())`,
      ),
    )
    .pipe(Effect.asVoid);

/**
 * The PostgreSQL append. Its insert alone stays the source of the audit, inbox and `LISTEN`
 * notification rows, through the database triggers.
 */
export const appendPostgresIssueActivity = (db: PgWriter, activity: IssueActivity) =>
  db.insert(issueActivity).values(activityValues(activity));

export const appendPostgresIssueActivities = (db: PgWriter, activities: readonly IssueActivity[]) =>
  activities.length
    ? db.insert(issueActivity).values(activities.map(activityValues)).pipe(Effect.asVoid)
    : Effect.void;

const activityValues = (activity: IssueActivity) => ({
  id: Bun.randomUUIDv7(),
  organisationId: activity.organisationId,
  issueId: activity.issueId,
  actorId: activity.actorId,
  source: activity.source,
  kind: activity.kind,
  data: activityData(activity),
});
