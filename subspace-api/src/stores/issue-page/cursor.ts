import { Effect } from "effect";
import type { Member } from "../../identity";
import type { IssueFilter } from "../../issue-filter";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";

export type IssueOrder = NonNullable<IssueFilter["order"]>;

const orderFields = {
  manual: ["number"],
  priority: ["priority", "createdAt"],
  activity: ["lastActivityAt", "createdAt"],
  created: ["createdAt"],
} as const;

export const issueSortFields = (order: IssueOrder) => orderFields[order];

export function issueCursorScope(
  member: Pick<Member, "organisationId" | "id">,
  filters: IssueFilter,
  parentFor?: string,
) {
  return {
    org: member.organisationId,
    actor: member.id,
    ...filters,
    ...(parentFor ? { parentFor } : {}),
    order: filters.order ?? "created",
    includeArchived: Boolean(filters.includeArchived),
  };
}

export const issuePagePosition = (scope: object, order: IssueOrder, cursor?: string) =>
  Effect.flatMap(cursorAnchor(scope, cursor), (anchor) => {
    if (anchor === undefined) return Effect.succeed(undefined);
    const fields = anchor.split(":");
    const id = fields.pop();
    const sort = issueSortFields(order);
    if (
      fields.length !== sort.length ||
      !id ||
      !isUuid(id) ||
      fields.some((field) => !/^\d{1,16}$/u.test(field) || !Number.isSafeInteger(Number(field)))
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
  number: number;
  priority: number;
  createdAt: Date;
  lastActivityAt: Date;
};

function issueCursorKey(issue: IssueKey, order: IssueOrder) {
  const fields = issueSortFields(order).map((field) => {
    if (field === "number") return String(issue.number).padStart(12, "0");
    if (field === "priority") return String(issue.priority || 5);
    return String(Number.MAX_SAFE_INTEGER - issue[field].valueOf()).padStart(16, "0");
  });
  return [...fields, issue.id].join(":");
}

export function finishIssuePage<T extends { issue: IssueKey }>(
  selected: T[],
  scope: object,
  order: IssueOrder,
  limit: number,
) {
  const items = selected.slice(0, limit);
  const nextCursor =
    selected.length > limit
      ? cursorAfter(scope, issueCursorKey(items[limit - 1]!.issue, order))
      : null;
  return { items, nextCursor };
}
