import {
  assigneeChoices,
  parentChoices,
  priorityChoices,
  withCurrent,
} from "@/pages/issues/choices.ts";
import {
  useLabels,
  useTrackers,
  useWorkflow,
} from "@/integrations/issues/queries.ts";
import { useAssignable } from "@/integrations/people/queries.ts";
import { defaultState } from "@/pages/issues/workflow.ts";

import type { EditorValues } from "./editor-model.ts";
import type { EditorMode } from "./editor-mode.ts";
import type { Choice } from "@/pages/issues/choices.ts";
import type { Label, WorkflowState } from "@/integrations/issues/types.ts";

/**
 * The catalogue's active labels, then any the issue carries that the
 * catalogue no longer offers (archived ones), so they show and can be
 * removed: the API refuses them in a new label list.
 */
function labelChoices(
  catalogue: readonly Label[] | undefined,
  attached: readonly Label[],
): readonly Label[] | undefined {
  if (catalogue === undefined) return;

  const ids = new Set(catalogue.map((label) => label.id));

  return [...catalogue, ...attached.filter((label) => !ids.has(label.id))];
}

function statesByPosition(
  states: readonly WorkflowState[],
  current: Choice | null,
): Choice[] {
  return withCurrent(
    states
      .toSorted((a, b) => a.position - b.position)
      .map(({ id, name }) => ({ id, name })),
    current,
  );
}

/**
 * What the drawer's selects offer for the chosen project, and the state and
 * assignee they show: the project's default state until one is chosen, and no
 * assignee when a new issue's project can't take the chosen person.
 */
export function useEditorChoices(mode: EditorMode, values: EditorValues) {
  const issue = mode.kind === "edit" ? mode.issue : null;

  const project =
    mode.kind === "create"
      ? mode.projects.find((item) => item.id === values.projectId)
      : undefined;

  const projectKey = issue ? issue.projectKey : (project?.key ?? null);
  const workflow = useWorkflow(projectKey);
  const trackers = useTrackers(projectKey, projectKey !== null);
  const people = useAssignable(projectKey);
  const labels = useLabels();
  const states = workflow.data ?? [];

  const stateId =
    values.stateId === "" ? (defaultState(states)?.id ?? "") : values.stateId;

  const assigneeKnown =
    issue !== null ||
    people.data === undefined ||
    people.data.some((person) => person.id === values.assigneeId);

  return {
    caption: issue ? issue.identifier : (project?.name ?? ""),
    projects:
      mode.kind === "create"
        ? mode.projects.map((item) => ({
            id: item.id,
            name: `${item.key} · ${item.name}`,
          }))
        : null,
    trackers: parentChoices(
      trackers.data ?? [],
      issue?.id ?? null,
      issue?.parent ?? null,
    ),
    states: statesByPosition(
      states,
      issue ? { id: issue.state.id, name: issue.state.name } : null,
    ),
    stateId,
    people: assigneeChoices(people.data ?? [], issue?.assignee ?? null),
    assigneeId: assigneeKnown ? values.assigneeId : "",
    priorities: priorityChoices,
    labels: labelChoices(labels.data, issue?.labels ?? []),
  };
}
