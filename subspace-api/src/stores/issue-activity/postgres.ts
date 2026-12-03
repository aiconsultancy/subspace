import { type Database } from "../../db";
import { issueActivity } from "../../schema";
import { activityData, type IssueActivity } from "./activity";

type PgWriter = Pick<(typeof Database)["Service"], "insert">;

/**
 * The PostgreSQL append. Its insert alone stays the source of the audit, inbox and `LISTEN`
 * notification rows, through the database triggers; its SQL is unchanged.
 */
export const appendPostgresIssueActivity = (db: PgWriter, activity: IssueActivity) =>
  db.insert(issueActivity).values({
    organisationId: activity.organisationId,
    issueId: activity.issueId,
    actorId: activity.actorId,
    source: activity.source,
    kind: activity.kind,
    data: activityData(activity),
  });
