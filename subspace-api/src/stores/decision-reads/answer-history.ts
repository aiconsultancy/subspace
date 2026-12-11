import { and, desc, eq } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { dateTime } from "../../validation";
import { decisionMember } from "./contract";

type Tables = Pick<typeof postgres | typeof sqlite, "decisionAnswerChanges" | "users">;
type Change = typeof postgres.decisionAnswerChanges.$inferSelect;
type Author = Parameters<typeof decisionMember>[0];

export function answerHistoryQuery(
  { decisionAnswerChanges: changes, users }: Tables,
  org: string,
  id: string,
) {
  return {
    join: and(
      eq(users.organisationId, changes.organisationId),
      eq(users.id, changes.changedByUserId),
    ),
    where: and(eq(changes.organisationId, org), eq(changes.decisionId, id)),
    order: desc(changes.decisionVersion),
  };
}

export function answerHistoryItem(
  { change, actor }: { change: Change; actor: Author },
  choices: boolean,
  notes: boolean,
) {
  return {
    id: change.id,
    from: {
      status: change.fromStatus,
      selectedOptionId: choices ? change.fromOptionId : null,
      optionLabel: choices ? change.fromOptionLabel : null,
      answerNotes: notes ? change.fromAnswerNotes : null,
    },
    to: {
      status: change.toStatus,
      selectedOptionId: choices ? change.toOptionId : null,
      optionLabel: choices ? change.toOptionLabel : null,
      answerNotes: notes ? change.toAnswerNotes : null,
    },
    reason: change.reason,
    changedBy: decisionMember(actor),
    changedAt: dateTime(change.changedAt),
  };
}

export type AnswerChangeItem = ReturnType<typeof answerHistoryItem>;
