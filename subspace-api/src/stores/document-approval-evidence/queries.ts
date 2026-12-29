import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect, Schema } from "effect";
import { approveDesign, approveDocument, requestDesignChanges } from "../../decision-constants";
import { HumanApprovalApprovers, RequiredHumanApprovalTypes } from "../../document-approval-policy";
import { HumanApprovalRules } from "../../human-approval-rules";
import type { DecisionStatus } from "../human-approvals/contract";

type Read = <A extends Record<string, unknown>>(
  statement: SQL,
) => Effect.Effect<readonly A[], EffectDrizzleQueryError>;

export type Target = {
  readonly documentId: string;
  readonly issueId: string;
  readonly revision: number;
  readonly design: boolean;
};

export type AnswerRow = {
  readonly decisionId: string;
  readonly version: number;
  readonly status: DecisionStatus;
  readonly option: string | null;
  readonly acceptedAt: Date | string | number | null;
  readonly acceptedBy: string | null;
  readonly rejectedAt: Date | string | number | null;
  readonly rejectedBy: string | null;
  readonly answerNotes: string | null;
  readonly revisionNotes: string | null;
  readonly progress: unknown;
};

type DecisionRow = AnswerRow & {
  readonly identifier: string;
  readonly projectId: string;
  readonly recordedById: string;
};

function targetCondition(choices: SQL, target: Target) {
  const field = target.design ? "designApproval" : "documentApproval";
  const other = target.design ? "documentApproval" : "designApproval";
  const approval = sql`(${choices} -> ${field})`;

  return sql`
    lower(${approval} ->> 'documentId') = ${target.documentId.toLowerCase()}
    and lower(${approval} ->> 'issueId') = ${target.issueId.toLowerCase()}
    and cast(${approval} -> 'documentRevision' as text) = ${String(target.revision)}
    and ${choices} ->> ${other} is null
  `;
}

const idsIn = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

const decodeTypes = Schema.decodeUnknownSync(Schema.fromJsonString(RequiredHumanApprovalTypes));
const decodeRules = Schema.decodeUnknownSync(Schema.fromJsonString(HumanApprovalRules));
const decodeSingles = Schema.decodeUnknownSync(Schema.fromJsonString(HumanApprovalApprovers));

/** The caller reads these rows under the same snapshot as the exact document revision. */
export function approvalEvidenceReads(read: Read, organisationId: string, readableProjects?: SQL) {
  const org = organisationId.toLowerCase();
  return {
    currentProject: (issueId: string) =>
      read<{
        id: string;
        initiativeId: string | null;
        frontend: boolean | number;
        active: boolean | number;
        types: string;
        rules: string;
        singles: string;
      }>(sql`
        select p.id, p.initiative_id as "initiativeId", p.require_frontend_design_approval as frontend,
          (p.archived_at is null and i.archived_at is null) as active,
          cast(p.required_human_approval_types as text) as types, cast(p.human_approval_rules as text) as rules,
          cast(p.human_approval_approvers as text) as singles
        from issues i join projects p on p.organisation_id = i.organisation_id and p.id = i.project_id
        where i.organisation_id = ${org} and i.id = ${issueId}
      `).pipe(
        Effect.map(
          ([row]) =>
            row && {
              id: row.id,
              initiativeId: row.initiativeId,
              frontend: Boolean(row.frontend),
              active: Boolean(row.active),
              types: decodeTypes(row.types),
              rules: decodeRules(row.rules),
              singles: decodeSingles(row.singles),
            },
        ),
      ),
    // Prefer a decision in the current project. A visible earlier project is historical context only.
    latestDecision: (target: Target, projectId: string) =>
      read<{
        identifier: string;
        projectId: string;
        status: DecisionStatus;
        option: string | null;
        actor: string | null;
        progress: string | null;
      }>(sql`
        select d.identifier, d.project_id as "projectId", d.status, d.selected_option_id as option,
          d.accepted_by_user_id as actor, cast(d.approval_progress as text) as progress
        from project_decision_issues link
        join project_decisions d on d.organisation_id = link.organisation_id and d.id = link.decision_id
        left join users u on u.organisation_id = d.organisation_id
          and u.id = coalesce(d.accepted_by_user_id, d.rejected_by_user_id)
        where link.organisation_id = ${org} and link.issue_id = ${target.issueId}
          and ${targetCondition(sql`d.choices`, target)}
          ${readableProjects ? sql`and d.project_id in ${readableProjects}` : sql.empty()}
          and (d.status = 'proposed' or (u.id is not null and u.agent_rank is null and (
            (d.status = 'accepted' and d.accepted_at is not null and d.selected_option_id = ${target.design ? approveDesign : approveDocument})
            or (d.status = 'rejected' and d.rejected_at is not null and d.selected_option_id = ${requestDesignChanges})
          )))
        order by (d.project_id = ${projectId}) desc,
          coalesce(d.accepted_at, d.rejected_at, d.created_at) desc, d.id desc
        limit 1
      `),
    decisions: (target: Target, after: string | undefined, limit: number) => {
      const field = target.design ? "designApproval" : "documentApproval";

      return read<DecisionRow>(sql`
        select d.id as "decisionId", d.identifier, d.project_id as "projectId",
          d.recorded_by_id as "recordedById", d.version, d.status, d.selected_option_id as option,
          d.accepted_at as "acceptedAt", d.accepted_by_user_id as "acceptedBy",
          d.rejected_at as "rejectedAt", d.rejected_by_user_id as "rejectedBy",
          d.answer_notes as "answerNotes", d.choices -> ${field} ->> 'revisionNotes' as "revisionNotes",
          d.approval_progress as progress
        from project_decision_issues link
        join project_decisions d on d.organisation_id = link.organisation_id and d.id = link.decision_id
        where link.organisation_id = ${org} and link.issue_id = ${target.issueId}
          and ${targetCondition(sql`d.choices`, target)}
          ${readableProjects ? sql`and d.project_id in ${readableProjects}` : sql.empty()}
          ${after === undefined ? sql.empty() : sql`and d.id > ${after.toLowerCase()}`}
        order by d.id
        limit ${limit}
      `);
    },
    snapshots: (target: Target, ids: readonly string[]) => {
      const field = target.design ? "designApproval" : "documentApproval";

      return read<AnswerRow>(sql`
        with answers as (
          select r.decision_id as "decisionId", r.number as version, r.snapshot ->> 'status' as status,
            r.snapshot ->> 'selectedOptionId' as option, r.snapshot ->> 'acceptedAt' as "acceptedAt",
            r.snapshot ->> 'acceptedByUserId' as "acceptedBy", r.snapshot ->> 'rejectedAt' as "rejectedAt",
            r.snapshot ->> 'rejectedByUserId' as "rejectedBy", r.snapshot ->> 'answerNotes' as "answerNotes",
            r.snapshot -> 'choices' -> ${field} ->> 'revisionNotes' as "revisionNotes",
            r.snapshot -> 'approvalProgress' as progress
          from project_decision_revisions r
          where r.organisation_id = ${org} and r.decision_id in (${idsIn(ids)})
            and r.snapshot ->> 'status' in ('accepted', 'rejected', 'superseded')
            and ${targetCondition(sql`(r.snapshot -> 'choices')`, target)}
        ), ranked as (
          select answers.*, row_number() over (
            partition by "decisionId", option, "acceptedAt", "acceptedBy", "rejectedAt", "rejectedBy"
            order by version
          ) as occurrence
          from answers
        )
        select * from ranked where occurrence = 1 order by "decisionId", version
      `);
    },
    humanIds: (ids: readonly string[]) =>
      read<{ readonly id: string }>(sql`
        select id from users
        where organisation_id = ${org} and id in (${idsIn(ids)})
          and agent_rank is null
      `),
  };
}
