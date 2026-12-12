import type { IssueType } from "@/integrations/issues/types.ts";

const issuePriorities = [0, 1, 2, 3, 4] as const;

/** The toolbar's applied filters. Unset values mean "any". */
export interface IssueFilters {
  readonly q?: string | undefined;
  readonly type?: IssueType | undefined;
  readonly hasEvidence?: boolean | undefined;
  readonly priority?: (typeof issuePriorities)[number] | undefined;
  readonly assignee?: "me" | "none" | undefined;
  /** "me", "none" (no owner), or a person's user id. */
  readonly owner?: string | undefined;
  readonly label?: string | undefined;
}

export function readIssueAssignee(value: unknown): IssueFilters["assignee"] {
  return value === "me" || value === "none" ? value : undefined;
}

export function readIssuePriority(value: unknown): IssueFilters["priority"] {
  return issuePriorities.find(
    (priority) => priority === value || String(priority) === value,
  );
}

/** The API's search takes up to 200 characters. */
export const maxSearchLength = 200;
