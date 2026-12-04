import { DateText } from "@/components/patterns/DateText.tsx";
import { estimateLabel } from "@/integrations/issues/choices.ts";

import { ChipValue } from "./ChipValue.tsx";
import { LinkValue } from "./LinkValue.tsx";
import { ListValue } from "./ListValue.tsx";
import { RecordedValue } from "./RecordedValue.tsx";

import type { RowId } from "./property-rows.ts";
import type { PropertyChoices } from "./use-property-choices.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

export interface PropertyValueProps {
  readonly row: RowId;
  readonly issue: IssueDetail;
  readonly project: Project | undefined;
  readonly milestones: PropertyChoices["milestones"];
}

const none = "—";

const cycleStates = {
  upcoming: "Upcoming",
  current: "Current",
  closed: "Finished",
} as const;

/** A row's value as read. */
export function PropertyValue({
  row,
  issue,
  project,
  milestones,
}: PropertyValueProps) {
  switch (row) {
    case "state":
    case "priority":
    case "owner":
    case "assignee": {
      return <ChipValue row={row} issue={issue} />;
    }

    case "readyForAgents": {
      return issue.readyForAgents ? "Yes" : "No";
    }

    case "dueDate": {
      return issue.dueDate === null ? none : <DateText value={issue.dueDate} />;
    }

    case "type": {
      return issue.type === "tracker" ? "Tracker" : "Issue";
    }

    case "estimate": {
      return issue.estimate === null
        ? none
        : estimateLabel(issue.estimate, project?.estimateScale);
    }

    case "cycle": {
      return issue.cycle === null
        ? none
        : `Cycle ${String(issue.cycle.number)} · ${cycleStates[issue.cycle.state]}`;
    }

    case "project":
    case "parent": {
      return <LinkValue row={row} issue={issue} project={project} />;
    }

    case "labels":
    case "milestone": {
      return <ListValue row={row} issue={issue} milestones={milestones} />;
    }

    default: {
      return <RecordedValue row={row} issue={issue} />;
    }
  }
}
