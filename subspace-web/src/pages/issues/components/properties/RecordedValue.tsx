import { DateText } from "@/components/patterns/DateText.tsx";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface RecordedValueProps {
  readonly row:
    | "created"
    | "started"
    | "completed"
    | "cancelled"
    | "archived"
    | "updated";
  readonly issue: IssueDetail;
}

/** When something happened to the issue, and by whom where the API says. */
export function RecordedValue({ row, issue }: RecordedValueProps) {
  const dates = {
    created: issue.createdAt,
    started: issue.startedAt,
    completed: issue.completedAt,
    cancelled: issue.canceledAt,
    archived: issue.archivedAt,
    updated: issue.updatedAt,
  };

  let by = null;

  if (row === "created") by = issue.createdBy;
  else if (row === "archived") by = issue.archivedBy;

  return (
    <span>
      <DateText value={dates[row]} />
      {by === null ? null : ` by ${by.displayName}`}
    </span>
  );
}
