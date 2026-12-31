import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { inboxNotice } from "../../notification-types";
import { decisionActivityFor } from "../../decision-activity";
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
    const activity = fields.entityType === "Decision" && decisionActivityFor(fields.action);
    if (!activity || !fields.entityId) {
      yield* recordAuditSqlite(tx, actor, fields);
      return;
    }
    const [audit] = yield* recordAuditSqlite(tx, actor, fields).returning({ id: auditLogs.id });
    if (!audit) return yield* Effect.die("The decision audit row was not returned.");

    const org = actor.organisationId;
    const id = fields.entityId;
    const [decision] = yield* tx
      .select({
        identifier: decisions.identifier,
        projectId: decisions.projectId,
        title: decisions.title,
        primaryIssueId: decisions.primaryIssueId,
        recordedById: decisions.recordedById,
        makerId: decisions.madeByUserId,
        assigneeId: decisions.assigneeId,
      })
      .from(decisions)
      .where(and(eq(decisions.organisationId, org), eq(decisions.id, id)));
    if (!decision) return;

    const { event, noticeType } = activity;
    const mentions = JSON.stringify(fields.changes.mentionUserIds ?? []);
    const commentId =
      typeof fields.changes.commentId === "string" ? fields.changes.commentId : null;
    if (noticeType !== null || event === "comment.edited") {
      const inserted = yield* tx.all<{ user_id: string }>(sql`
        with candidates as (
          select value as user_id, 1 as mentioned from json_each(${mentions})
          union all select ${decision.recordedById}, 0 where ${noticeType} is not null
          union all select ${decision.makerId}, 0 where ${noticeType} is not null
          union all select ${decision.assigneeId}, 0 where ${noticeType} is not null
        ), recipients as (
          select u.id, max(c.mentioned) as mentioned
          from candidates c join users u on u.organisation_id = ${org} and u.id = c.user_id and u.active
          where u.id <> ${actor.id}
          group by u.id
        )
        insert into issue_notifications (organisation_id, user_id, issue_id, project_id, decision_id,
          comment_id, actor_user_id, change_id, type, title, body)
        select ${org}, r.id, (
            select i.id from project_decision_issues l join issues i
              on i.organisation_id = l.organisation_id and i.id = l.issue_id
            where l.organisation_id = ${org} and l.decision_id = ${id}
            order by case when i.id = ${decision.primaryIssueId} then 0 else 1 end, i.number, i.id limit 1
          ),
          ${decision.projectId}, ${id}, ${commentId}, ${actor.id}, ${audit.id},
          case when r.mentioned then 'mentioned' else ${noticeType} end, ${decision.title},
          ${actor.displayName} || case
            when r.mentioned then ' mentioned you.'
            when ${noticeType} = 'decisionAnswerChanged' then ' changed a decision answer.'
            else ' commented on a decision.' end
        from recipients r
        where true
        on conflict do nothing returning user_id
      `);
      for (const row of inserted) yield* publishAfterCommit(inboxNotice(org, row.user_id));
    }

    yield* publishAfterCommit(
      JSON.stringify({
        organisationId: org,
        projectId: decision.projectId,
        decisionId: id,
        identifier: decision.identifier,
        action: event,
        actorType: memberKind(actor),
      }),
    );
  });
}
