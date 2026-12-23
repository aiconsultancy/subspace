import { Effect } from "effect";
import type { Member } from "../../identity";
import type { IssueFilter } from "../../issue-filter";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";

export type IssueOrder = NonNullable<IssueFilter["order"]>;

const orderFields = {
  manual: ["projectRank"],
  siblings: ["subIssueRank"],
  priority: ["priority", "dueDay", "oldest"],
  activity: ["lastActivityAt", "createdAt"],
  created: ["createdAt"],
} as const;

export type IssueScope = ReturnType<typeof issueCursorScope>;

export const manualRank = (scope: IssueScope) =>
  scope.parent && scope.parent !== "none" ? "subIssueRank" : "projectRank";

export const issueSortFields = (order: IssueOrder, scope: IssueScope) =>
  orderFields[order === "manual" && manualRank(scope) === "subIssueRank" ? "siblings" : order];

export function issueCursorScope(
  member: Pick<Member, "organisationId" | "id">,
  filters: IssueFilter,
  parentFor?: string,
) {
  return {
    org: member.organisationId,
    actor: member.id,
    ...filters,
    ...(filters.order === "manual" || filters.order === "priority" ? { sortVersion: 2 } : {}),
    ...(parentFor ? { parentFor } : {}),
    order: filters.order ?? "created",
    includeArchived: Boolean(filters.includeArchived),
  };
}

export const issuePagePosition = (scope: IssueScope, order: IssueOrder, cursor?: string) =>
  Effect.flatMap(cursorAnchor(scope, cursor), (anchor) => {
    if (anchor === undefined) return Effect.succeed(undefined);
    const fields = anchor.split(":");
    const id = fields.pop();
    const sort = issueSortFields(order, scope);
    if (
      fields.length !== sort.length ||
      !id ||
      !isUuid(id) ||
      fields.some((field) => !/^-?\d{1,16}$/u.test(field) || !Number.isSafeInteger(Number(field)))
    )
      return Effect.fail(problem(400, "The cursor position is invalid."));

    const numbers = fields.map((value, index) => {
      const field = sort[index];
      return field === "createdAt" || field === "lastActivityAt"
        ? Number(value) - Number.MAX_SAFE_INTEGER
        : Number(value);
    });
    return Effect.succeed({ numbers, id });
  });

type IssueKey = {
  id: string;
  projectRank: number;
  subIssueRank: number | null;
  dueDate: string | null;
  priority: number;
  createdAt: Date;
  lastActivityAt: Date;
};

function issueCursorKey(issue: IssueKey, order: IssueOrder, scope: IssueScope) {
  const fields = issueSortFields(order, scope).map((field) => {
    if (field === "projectRank" || field === "subIssueRank") return String(issue[field]);
    if (field === "oldest") return String(issue.createdAt.valueOf());
    if (field === "dueDay")
      return String(issue.dueDate ? Date.parse(issue.dueDate) / 86_400_000 : 4_000_000);
    if (field === "priority") return String(issue.priority || 5);
    return String(Number.MAX_SAFE_INTEGER - issue[field].valueOf()).padStart(16, "0");
  });
  return [...fields, issue.id].join(":");
}

export function finishIssuePage<T extends { issue: IssueKey }>(
  selected: T[],
  scope: IssueScope,
  order: IssueOrder,
  limit: number,
) {
  const items = selected.slice(0, limit);
  const nextCursor =
    selected.length > limit
      ? cursorAfter(scope, issueCursorKey(items[limit - 1]!.issue, order, scope))
      : null;
  return { items, nextCursor };
}
