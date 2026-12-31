import { Effect } from "effect";
import type { HumanApprovalStatus } from "../../human-approvals";
import type { IssueDetail, IssueSubscriptionState, Relation } from "../../issue-contract";
import { mentionStatuses } from "../../mentions";
import { cursorAfter } from "../../paging";
import { isProblem } from "../../problems";
import { person } from "../../projects";
import { dateTimeOrNull } from "../../validation";
import type { LinkedRelationRow } from "../issue-relations/selection";
import {
  assembleIssueSnapshot,
  emptySnapshotFacts,
  type IssueSnapshot,
} from "../issue-snapshot/contract";
import { issueDto, issueReference, type SummaryRow } from "../issue-summary/summary";

export const visibleApprovalStatus = (approval?: typeof HumanApprovalStatus.Type) =>
  approval && (approval.items.length || approval.frontendDesignRequired) ? approval : undefined;

export const issueDetailRelationsLimit = 20;

/** Acknowledge the row authorised by the write when its related detail is no longer visible. */
export function completeIssueReply<E>(
  committed: SummaryRow,
  detail: Effect.Effect<typeof IssueDetail.Type, E>,
) {
  return detail.pipe(
    Effect.catchIf(
      (error) => isProblem(error) && (error.status === 403 || error.status === 404),
      () =>
        Effect.as(
          Effect.logDebug("Returning the committed issue without related detail."),
          issueDetailDto(
            committed,
            { rows: [] },
            { items: [], nextCursor: null },
            {
              snapshot: assembleIssueSnapshot(emptySnapshotFacts, [], []),
              todos: [],
              relations: { items: [], nextCursor: null },
              subscription: undefined,
            },
          ),
        ),
    ),
  );
}

/** Shapes an issue detail from rows that a backend has read on the caller's snapshot. */
export function issueDetailDto<Todo>(
  row: SummaryRow,
  links: { readonly rows: readonly SummaryRow[]; readonly duplicateId?: string },
  children: { readonly items: readonly SummaryRow[]; readonly nextCursor: string | null },
  facts: {
    readonly snapshot: IssueSnapshot;
    readonly todos: Todo;
    readonly relations: {
      readonly items: readonly (typeof Relation.Type)[];
      readonly nextCursor: string | null;
    };
    readonly subscription: typeof IssueSubscriptionState.Type | undefined;
  },
) {
  const { issue } = row;
  const { snapshot } = facts;
  const parent = links.rows.find(({ issue: target }) => target.id === issue.parentId);
  const duplicate = links.rows.find(({ issue: target }) => target.id === links.duplicateId);
  return {
    ...issueDto(row, snapshot),
    description: issue.description,
    mentions: mentionStatuses(issue.description, snapshot.membersById),
    todos: facts.todos,
    createdBy: person(snapshot.membersById.get(issue.createdById)),
    startedAt: dateTimeOrNull(issue.startedAt),
    completedAt: dateTimeOrNull(issue.completedAt),
    canceledAt: dateTimeOrNull(issue.canceledAt),
    archivedBy: issue.archivedById ? person(snapshot.membersById.get(issue.archivedById)) : null,
    parent: parent ? issueReference(parent) : null,
    duplicateOf: duplicate ? issueReference(duplicate) : null,
    children: { ...children, items: children.items.map((child) => issueDto(child, snapshot)) },
    relations: facts.relations,
    subscription: facts.subscription ?? { subscribed: false, explicitChoice: false },
  };
}

/**
 * Summarises one page of linked issues. `linked` holds one row past `limit`, which proves that a
 * next page exists. Each summary keeps the directed kind of the link it was selected by.
 */
export function linkedRelationPage(
  scope: object,
  linked: readonly LinkedRelationRow[],
  limit: number,
) {
  const selected = linked.slice(0, limit);
  const ids = selected.map(({ id }) => id);
  return {
    ids,
    page: <T extends { readonly id: string }>(summaries: readonly T[]) => {
      const byId = new Map(summaries.map((item) => [item.id, item]));
      return {
        items: selected.flatMap(({ id, kind }) => {
          const item = byId.get(id);
          return item ? [{ ...item, kind }] : [];
        }),
        nextCursor: linked.length > limit ? cursorAfter(scope, selected[limit - 1]!.key) : null,
      };
    },
  };
}
