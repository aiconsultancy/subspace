import { Effect } from "effect";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { issuePriorityOrder } from "../../issue-order";
import type { Member } from "../../identity";
import type { IssueFilter } from "../../issue-filter";
import { cursorAfter, cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { isUuid } from "../../validation";

const orderFields = {
  projectRank: ["projectRank"],
  subIssueRank: ["subIssueRank"],
  priority: ["priority", "dueDay", "oldest"],
  activity: ["lastActivityAt", "createdAt"],
  created: ["createdAt"],
} as const;

export type IssueScope = ReturnType<typeof issueCursorScope>;

function effectiveOrder({ order, parent }: IssueFilter): keyof typeof orderFields {
  if (order !== "manual") return order ?? "created";
  return parent && parent !== "none" ? "subIssueRank" : "projectRank";
}

export function issueOrderKeys(
  issues: Record<
    "projectRank" | "subIssueRank" | "priority" | "createdAt" | "lastActivityAt",
    SQLWrapper
  >,
  dueDay: SQL,
  oldest: SQLWrapper,
  descending: (column: SQLWrapper) => SQL,
) {
  return {
    projectRank: sql`${issues.projectRank}`,
    subIssueRank: sql`${issues.subIssueRank}`,
    dueDay,
    oldest: sql`${oldest}`,
    priority: issuePriorityOrder(issues.priority),
    createdAt: descending(issues.createdAt),
    lastActivityAt: descending(issues.lastActivityAt),
  };
}

export const issueSortFields = (scope: IssueScope) => orderFields[scope.order];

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
    order: effectiveOrder(filters),
    includeArchived: Boolean(filters.includeArchived),
  };
}

export function issuePagePosition<E>(
  scope: IssueScope,
  cursor: string | undefined,
  readAnchor: (
    id: string,
  ) => Effect.Effect<readonly { issue: Pick<IssueKey, "projectRank" | "subIssueRank"> }[], E>,
) {
  return Effect.gen(function* () {
    const anchor = yield* cursorAnchor(scope, cursor);
    if (anchor === undefined) return;
    const fields = anchor.split(":");
    const id = fields.pop();
    const sort = issueSortFields(scope);
    if (
      fields.length !== sort.length ||
      !id ||
      !isUuid(id) ||
      fields.some((field) => !/^-?\d{1,16}$/u.test(field) || !Number.isSafeInteger(Number(field)))
    )
      return yield* Effect.fail(problem(400, "The cursor position is invalid."));

    // Compaction can shift the anchor. If it left the visible list, use its saved key.
    if (scope.order === "projectRank" || scope.order === "subIssueRank") {
      const [row] = yield* readAnchor(id);
      const rank = row?.issue[scope.order] ?? Number(fields[0]);
      return { id, numbers: [rank] };
    }

    const numbers = fields.map((value, index) => {
      const field = sort[index];
      return field === "createdAt" || field === "lastActivityAt"
        ? Number(value) - Number.MAX_SAFE_INTEGER
        : Number(value);
    });
    return { numbers, id };
  });
}

type IssueKey = {
  id: string;
  projectRank: number;
  subIssueRank: number | null;
  dueDate: string | null;
  priority: number;
  createdAt: Date;
  lastActivityAt: Date;
};

function issueCursorKey(issue: IssueKey, scope: IssueScope) {
  const fields = issueSortFields(scope).map((field) => {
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
  limit: number,
) {
  const items = selected.slice(0, limit);
  const nextCursor =
    selected.length > limit
      ? cursorAfter(scope, issueCursorKey(items[limit - 1]!.issue, scope))
      : null;
  return { items, nextCursor };
}
