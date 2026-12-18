import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { Member } from "../../identity";
import type { decisionAnswerChanges } from "../../schema";
import { dateTime } from "../../validation";
import { canReadDecisionApproval } from "../decision-access/policy";
import {
  type DecisionAccess,
  type DecisionIssueLink,
  type DecisionJoin,
  type DecisionSummaryRow,
  decisionMember,
  decisionViewWith,
  mayReadAnswerNotes,
} from "./contract";

type Change = typeof decisionAnswerChanges.$inferSelect;
export type AnswerHistoryRow = Pick<
  Change,
  | "id"
  | "fromStatus"
  | "fromOptionId"
  | "fromOptionLabel"
  | "fromCustomAnswer"
  | "fromAnswerNotes"
  | "toStatus"
  | "toOptionId"
  | "toOptionLabel"
  | "toCustomAnswer"
  | "toAnswerNotes"
  | "reason"
  | "changedByUserId"
> & {
  changedAt: Date | string | number;
  displayName: string;
  active: boolean | number;
  agentRank: Member["agentRank"];
};

function historyItem(change: AnswerHistoryRow, exposed: boolean, notes: boolean) {
  return {
    id: change.id,
    from: {
      status: change.fromStatus,
      selectedOptionId: exposed ? change.fromOptionId : null,
      optionLabel: exposed ? change.fromOptionLabel : null,
      customAnswer: notes && exposed ? change.fromCustomAnswer : null,
      answerNotes: notes ? change.fromAnswerNotes : null,
    },
    to: {
      status: change.toStatus,
      selectedOptionId: exposed ? change.toOptionId : null,
      optionLabel: exposed ? change.toOptionLabel : null,
      customAnswer: notes && exposed ? change.toCustomAnswer : null,
      answerNotes: notes ? change.toAnswerNotes : null,
    },
    reason: change.reason,
    changedBy: decisionMember({
      id: change.changedByUserId,
      displayName: change.displayName,
      active: Boolean(change.active),
      agentRank: change.agentRank,
    }),
    changedAt: dateTime(new Date(change.changedAt)),
  };
}

export type AnswerChangeItem = ReturnType<typeof historyItem>;

export function decisionDetailWith<E>(
  read: (statement: SQL) => Effect.Effect<readonly AnswerHistoryRow[], E>,
  access: DecisionAccess,
  {
    row,
    links,
    related,
  }: {
    row: DecisionJoin;
    links: readonly DecisionIssueLink[];
    related: ReadonlyMap<string, DecisionSummaryRow>;
  },
) {
  return Effect.gen(function* () {
    const exposed = yield* canReadDecisionApproval(
      access.reads,
      access.policy,
      row.decision.choices,
    );
    const detail = yield* decisionViewWith(access, row, links, related, exposed);
    const rows = yield* read(sql`
      select c.id, c.from_status as "fromStatus", c.from_option_id as "fromOptionId",
        c.from_option_label as "fromOptionLabel", c.from_custom_answer as "fromCustomAnswer", c.from_answer_notes as "fromAnswerNotes",
        c.to_status as "toStatus", c.to_option_id as "toOptionId", c.to_option_label as "toOptionLabel",
        c.to_custom_answer as "toCustomAnswer", c.to_answer_notes as "toAnswerNotes", c.reason, c.changed_by_user_id as "changedByUserId",
        c.changed_at as "changedAt", u.display_name as "displayName", u.active, u.agent_rank as "agentRank"
      from decision_answer_changes c join users u
        on u.organisation_id = c.organisation_id and u.id = c.changed_by_user_id
      where c.organisation_id = ${access.member.organisationId} and c.decision_id = ${detail.id}
      order by c.decision_version desc
    `);
    const notes = exposed && mayReadAnswerNotes(access.member, row.decision);
    return { ...detail, answerChanges: rows.map((change) => historyItem(change, exposed, notes)) };
  });
}
