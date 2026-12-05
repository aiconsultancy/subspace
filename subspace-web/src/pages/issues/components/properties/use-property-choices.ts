import {
  assigneeChoices,
  estimateChoices,
  milestoneChoices,
  ownerChoices,
  parentChoices,
  priorityChoices,
  stateChoices,
  typeChoices,
} from "@/pages/issues/choices.ts";
import { useLabels, useTrackers } from "@/integrations/issues/queries.ts";
import { useMilestones } from "@/integrations/milestones/queries.ts";
import { useAssignable } from "@/integrations/people/queries.ts";

import type { Choice } from "@/pages/issues/choices.ts";
import type { PropertyField } from "@/pages/issues/properties.ts";
import type {
  IssueDetail,
  WorkflowState,
} from "@/integrations/issues/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

/**
 * The lists the property being edited chooses from, read the first time
 * they are needed (once per project); each keeps the issue's current value.
 * The milestones are also read to name the issue's milestone.
 */
export function usePropertyChoices(
  field: PropertyField | null,
  issue: IssueDetail,
  project: Project | undefined,
  states: readonly WorkflowState[] | undefined,
) {
  const key = issue.projectKey;
  const people = useAssignable(key, field === "owner" || field === "assignee");
  const trackers = useTrackers(key, field === "parent");

  const milestones = useMilestones(
    key,
    field === "milestone" || issue.milestoneId !== null,
  );

  const labels = useLabels(field === "labels");

  const select: Partial<Record<PropertyField, Choice[]>> = {
    state: stateChoices(states ?? [], issue.state),
    priority: [...priorityChoices],
    owner: ownerChoices(people.data ?? [], issue.owner),
    assignee: assigneeChoices(people.data ?? [], issue.assignee),
    milestone: milestoneChoices(milestones.data ?? [], issue.milestoneId),
    parent: parentChoices(trackers.data ?? [], issue.id, issue.parent),
    type: [...typeChoices],
    estimate: estimateChoices(project?.estimateScale, issue.estimate),
  };

  return {
    choices: (row: PropertyField) => select[row] ?? [],
    milestones,
    labels,
  };
}

export type PropertyChoices = ReturnType<typeof usePropertyChoices>;
