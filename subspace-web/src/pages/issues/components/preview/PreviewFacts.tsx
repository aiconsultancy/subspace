import { DateText } from "@/components/patterns/DateText.tsx";
import { LabelTag } from "@/components/patterns/LabelTag.tsx";
import { Priority } from "@/components/patterns/Priority.tsx";
import { ProgressBar } from "@/components/patterns/ProgressBar.tsx";

import { Fact } from "./PreviewFact.tsx";

import type { IssueSummary, Person } from "@/integrations/issues/types.ts";
import type { ParentRef } from "@/pages/issues/tree.ts";

function personText(person: Person | null, nobody: string) {
  if (!person) return nobody;

  return person.kind === "agent"
    ? `${person.displayName} (agent)`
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
  const pulls = issue.pullRequestSummary;

  return (
    <dl className="m-0 grid grid-cols-[110px_minmax(0,1fr)] items-center gap-x-4 gap-y-1.5">
      {parent ? (
        <Fact term="Tracker">{`${parent.identifier} · ${parent.title}`}</Fact>
      ) : null}
      {issue.progress ? (
        <Fact term="Progress">
          <ProgressBar
            done={issue.progress.done}
            total={issue.progress.total}
            caption="long"
            size="md"
            label="Sub-issues done"
          />
        </Fact>
      ) : null}
      <Fact term="Priority">
        <Priority priority={issue.priority} showLabel />
      </Fact>
      {issue.labels.length > 0 ? (
        <Fact term="Labels">
          <span className="flex flex-wrap gap-1">
            {issue.labels.map((label) => (
              <LabelTag key={label.id} name={label.name} colour={label.color} />
            ))}
          </span>
        </Fact>
      ) : null}
      {issue.estimate === null ? null : (
        <Fact term="Estimate">{String(issue.estimate)}</Fact>
      )}
      {issue.dueDate === null ? null : (
        <Fact term="Due">
          <DateText value={issue.dueDate} />
        </Fact>
      )}
      {issue.type === "tracker" ? null : (
        <Fact term="Agents">
          {issue.readyForAgents ? "Ready for agents" : "Not ready for agents"}
        </Fact>
      )}
      {pulls && pulls.total > 0 ? (
        <Fact term="Pull requests">{pullRequestText(pulls)}</Fact>
      ) : null}
      <Fact term="Assignee">{personText(issue.assignee, "Unassigned")}</Fact>
      <Fact term="Owner">{personText(issue.owner, "No owner")}</Fact>
      <Fact term="Changed">
        <DateText value={issue.updatedAt} format="age" />
      </Fact>
    </dl>
  );
}
