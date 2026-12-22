import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import type { Effect } from "effect";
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

/** The caller reads these rows under the same snapshot as the exact document revision. */
export function approvalEvidenceReads(read: Read, organisationId: string, readableProjects?: SQL) {
  const org = organisationId.toLowerCase();
  return {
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
