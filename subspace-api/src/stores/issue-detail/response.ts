import { Effect } from "effect";
import type { HumanApprovalStatus } from "../../human-approvals";
import type { IssueSubscriptionState, Relation } from "../../issue-contract";
import { mentionStatuses } from "../../mentions";
import { cursorAfter } from "../../paging";
import { person } from "../../projects";
import { dateTimeOrNull } from "../../validation";
import type { LinkedRelationRow } from "../issue-relations/selection";
import type { IssueSnapshot } from "../issue-snapshot/contract";
import { issueDto, issueReference, type SummaryRow } from "../issue-summary/summary";

export const visibleApprovalStatus = (approval?: typeof HumanApprovalStatus.Type) =>
  approval && (approval.items.length || approval.frontendDesignRequired) ? approval : undefined;

export const issueDetailRelationsLimit = 20;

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
export function linkedRelationPage<T extends object, E, R>(
  scope: object,
  linked: readonly LinkedRelationRow[],
  limit: number,
  summaries: (ids: readonly string[]) => Effect.Effect<readonly T[], E, R>,
) {
  const selected = linked.slice(0, limit);
  return Effect.map(summaries(selected.map(({ id }) => id)), (items) => ({
    items: items.map((item, index) => ({ ...item, kind: selected[index]!.kind })),
    nextCursor: linked.length > limit ? cursorAfter(scope, selected[limit - 1]!.key) : null,
  }));
}
