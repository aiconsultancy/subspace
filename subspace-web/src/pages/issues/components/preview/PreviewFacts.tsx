import { DateText } from "@/components/patterns/DateText.tsx";
import { LabelTag } from "@/components/patterns/LabelTag.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";

import {
  projectByKey,
  useProjectDirectory,
} from "@/integrations/projects/directory.ts";
import { estimateLabel } from "@/pages/issues/choices.ts";
import { agentRank } from "@/pages/issues/components/people.ts";

import type { ReactNode } from "react";
import type { IssueSummary, Person } from "@/integrations/issues/types.ts";
import type { ParentRef } from "@/pages/issues/tree.ts";

/** One term and its value. */
function fact(term: string, value: ReactNode) {
  return (
    <>
      <dt className="text-muted-foreground">{term}</dt>
      <dd className="m-0 min-w-0 wrap-anywhere">{value}</dd>
    </>
  );
}

function personText(person: Person | null, nobody: string) {
  if (!person) return nobody;

  return person.kind === "agent"
    ? `${person.displayName} (${agentRank(person) ?? "agent"})`
    : person.displayName;
}

function pullRequestText(
  summary: NonNullable<IssueSummary["pullRequestSummary"]>,
) {
  const parts = [
    [summary.open, "open"],
    [summary.merged, "merged"],
    [summary.closed, "closed"],
  ] as const;

  return parts
    .flatMap(([count, state]) =>
      count > 0 ? [`${String(count)} ${state}`] : [],
    )
    .join(", ");
}

export interface PreviewFactsProps {
  readonly issue: IssueSummary;
  readonly parent: ParentRef | null;
}

/** The preview's facts: parent, progress, priority, labels, dates, readiness, pull requests and people. */
export function PreviewFacts({ issue, parent }: PreviewFactsProps) {
  const directory = useProjectDirectory();
  const project = projectByKey(directory.data ?? [], issue.projectKey);
  const pulls = issue.pullRequestSummary;

  return (
    <dl className="m-0 grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5">
      {parent
        ? fact("Tracker", `${parent.identifier} · ${parent.title}`)
        : null}
      {issue.progress
        ? fact(
            "Progress",
            <ProgressBar
              done={issue.progress.done}
              total={issue.progress.total}
              caption="long"
              size="md"
              label="Sub-issues done"
            />,
          )
        : null}
      {fact("Priority", <Priority priority={issue.priority} showLabel />)}
      {issue.labels.length > 0
        ? fact(
            "Labels",
            <span className="flex flex-wrap gap-1">
              {issue.labels.map((label) => (
                <LabelTag
                  key={label.id}
                  name={label.name}
                  colour={label.color}
                />
              ))}
            </span>,
          )
        : null}
      {issue.estimate === null
        ? null
        : fact(
            "Estimate",
            estimateLabel(issue.estimate, project?.estimateScale),
          )}
      {issue.dueDate === null
        ? null
        : fact("Due", <DateText value={issue.dueDate} />)}
      {issue.type === "tracker"
        ? null
        : fact(
            "Agents",
            issue.readyForAgents ? "Ready for agents" : "Not ready for agents",
          )}
      {pulls && pulls.total > 0
        ? fact("Pull requests", pullRequestText(pulls))
        : null}
      {fact("Assignee", personText(issue.assignee, "Unassigned"))}
      {fact("Owner", personText(issue.owner, "No owner"))}
      {fact("Changed", <DateText value={issue.updatedAt} format="age" />)}
    </dl>
  );
}
