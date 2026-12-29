import type { IssueType } from "@/integrations/issues/types.ts";

const issuePriorities = [0, 1, 2, 3, 4] as const;

/** The toolbar's applied filters. Unset values mean "any". */
export interface IssueFilters {
  readonly q?: string | undefined;
  readonly type?: IssueType | undefined;
  readonly hasEvidence?: boolean | undefined;
  readonly priority?: (typeof issuePriorities)[number] | undefined;
  /** Match any selected user ID, "me", or "none". */
  readonly assignee?: readonly string[] | undefined;
  readonly owner?: readonly string[] | undefined;
  readonly label?: string | undefined;
}

export function readIssuePriority(value: unknown): IssueFilters["priority"] {
  return issuePriorities.find(
    (priority) => priority === value || String(priority) === value,
  );
}

/** The API's search takes up to 200 characters. */
export const maxSearchLength = 200;
