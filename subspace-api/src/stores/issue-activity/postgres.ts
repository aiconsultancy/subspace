import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { type Database } from "../../db";
import { postgresReferenceIds } from "../../db/reference-ids";
import { type Member, memberKind } from "../../identity";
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

/**
 * Sends the live event of each issue alone, for a change to a link that another issue's write made.
 * Nothing of their own changed, so their versions, dates, histories and followers' inboxes stay.
 */
export const hintIssuesPostgres = (
  db: Pick<(typeof Database)["Service"], "execute">,
  member: Member,
  issueIds: readonly string[],
) =>
  issueIds.length
    ? db
        .execute(
          sql`
            select pg_notify('subspace_issues', jsonb_build_object(
              'organisationId', i.organisation_id, 'projectId', i.project_id, 'projectKey', p.key,
              'issueId', i.id, 'identifier', i.identifier, 'parentIdentifier', parent.identifier,
              'version', i.version, 'action', 'issueUpdated',
              'actorType', ${memberKind(member)}::text, 'occurredAt', now()
            )::text)
            from issues i
            join projects p on p.organisation_id = i.organisation_id and p.id = i.project_id
            left join issues parent
              on parent.organisation_id = i.organisation_id and parent.id = i.parent_id
            where i.organisation_id = ${member.organisationId}
              and ${postgresReferenceIds(sql`i.id`, issueIds)}
          `,
          "objects",
        )
        .pipe(Effect.asVoid)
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
