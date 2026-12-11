import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { decisionActivityActions } from "../../decision-activity";
import { auditLogs, decisions } from "../../db/sqlite-schema";
import { memberKind, type Member } from "../../identity";
import type { AuditFields } from "../audit/contract";
import { recordAuditSqlite } from "../audit/sqlite";
import type { IssueActivityPublisher, SqliteIssueTransaction } from "../issue-activity/sqlite";

export function recordDecisionActivitySqlite(
  tx: SqliteIssueTransaction,
  actor: Member,
  fields: AuditFields,
  publishAfterCommit: IssueActivityPublisher,
) {
  return Effect.gen(function* () {
    const [audit] = yield* recordAuditSqlite(tx, actor, fields).returning({ id: auditLogs.id });
    if (!audit) return yield* Effect.die("The decision audit row was not returned.");
    if (!Object.hasOwn(decisionActivityActions, fields.action) || !fields.entityId) return;

    const eventAction =
      decisionActivityActions[fields.action as keyof typeof decisionActivityActions];
    const org = actor.organisationId;
    const id = fields.entityId;
    const [decision] = yield* tx
      .select({ identifier: decisions.identifier, projectId: decisions.projectId })
      .from(decisions)
      .where(and(eq(decisions.organisationId, org), eq(decisions.id, id)));
    if (!decision) return;

    const type =
      eventAction === "decision.answerChanged"
        ? "decisionAnswerChanged"
        : eventAction === "comment.created"
          ? "decisionCommentAdded"
          : null;
    const mentions = JSON.stringify(fields.changes.mentionUserIds ?? []);
    const commentId =
      typeof fields.changes.commentId === "string" ? fields.changes.commentId : null;
    if (type !== null || eventAction === "comment.edited") {
      yield* tx.run(sql`
        with decision as (
          select * from project_decisions where organisation_id = ${org} and id = ${id}
        ), candidates as (
          select value as user_id, 1 as mentioned from json_each(${mentions})
          union all select recorded_by_id, 0 from decision where ${type} is not null
          union all select made_by_user_id, 0 from decision where ${type} is not null
          union all select assignee_id, 0 from decision where ${type} is not null
        ), recipients as (
          select u.id, max(c.mentioned) as mentioned
          from candidates c join users u on u.organisation_id = ${org} and u.id = c.user_id and u.active
          where u.id <> ${actor.id}
          group by u.id
        )
        insert into issue_notifications (organisation_id, user_id, issue_id, project_id, decision_id,
          comment_id, actor_user_id, change_id, type, title, body)
        select d.organisation_id, r.id, (
            select i.id from project_decision_issues l join issues i
              on i.organisation_id = l.organisation_id and i.id = l.issue_id
            where l.organisation_id = d.organisation_id and l.decision_id = d.id and i.project_id = d.project_id
            order by case when i.id = d.primary_issue_id then 0 else 1 end, i.number, i.id limit 1
          ),
          d.project_id, d.id, ${commentId}, ${actor.id}, ${audit.id},
          case when r.mentioned then 'mentioned' else ${type} end, d.title,
          ${actor.displayName} || case
            when r.mentioned then ' mentioned you.'
            when ${type} = 'decisionAnswerChanged' then ' changed a decision answer.'
            else ' commented on a decision.' end
        from recipients r cross join decision d
        where true
        on conflict do nothing
      `);
    }

    yield* publishAfterCommit(
      JSON.stringify({
        organisationId: org,
        projectId: decision.projectId,
        decisionId: id,
        identifier: decision.identifier,
        action: eventAction,
        actorType: memberKind(actor),
      }),
    );
  });
}
