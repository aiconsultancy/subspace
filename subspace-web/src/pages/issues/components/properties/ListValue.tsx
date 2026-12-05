import { LabelTag } from "@/components/patterns/LabelTag.tsx";

import type { PropertyChoices } from "./use-property-choices.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface ListValueProps {
  readonly row: "labels" | "milestone";
  readonly issue: IssueDetail;
  readonly milestones: PropertyChoices["milestones"];
}

/** The issue's labels, or its milestone named from the project's list. */
export function ListValue({ row, issue, milestones }: ListValueProps) {
  if (row === "labels")
    return issue.labels.length === 0 ? (
      "—"
    ) : (
      <span className="flex flex-wrap gap-1">
        {issue.labels.map((label) => (
          <LabelTag key={label.id} name={label.name} colour={label.color} />
        ))}
      </span>
    );

  if (issue.milestoneId === null) return "—";

  if (milestones.data === undefined)
    return milestones.isError ? "Name not available" : "Loading…";

  return (
    milestones.data.find((item) => item.id === issue.milestoneId)?.name ??
    "Name not available"
  );
}
