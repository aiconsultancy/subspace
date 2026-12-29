import { PersonChip } from "@/components/patterns/PersonChip.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { StateIcon } from "@/components/patterns/StateIcon.tsx";
import { chipPerson } from "@/pages/issues/components/people.ts";

import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface ChipValueProps {
  readonly row: "state" | "priority" | "owner" | "assignee";
  readonly issue: IssueDetail;
}

/** State, priority, owner or assignee, with its icon or avatar. */
export function ChipValue({ row, issue }: ChipValueProps) {
  switch (row) {
    case "state": {
      return (
        <span className="inline-flex items-center gap-1.5">
          <StateIcon type={issue.state.type} name={issue.state.name} />
          {issue.state.name}
        </span>
      );
    }

    case "priority": {
      return <Priority priority={issue.priority} showLabel />;
    }

    case "owner": {
      return (
        <PersonChip person={chipPerson(issue.owner)} emptyLabel="No owner" />
      );
    }

    default: {
      return <PersonChip person={chipPerson(issue.assignee)} />;
    }
  }
}
