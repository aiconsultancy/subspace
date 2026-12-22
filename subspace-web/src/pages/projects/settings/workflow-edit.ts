import { humanise, stateTypeLabel } from "@/lib/format/statuses.ts";

import type { useSettingsChange } from "@/integrations/projects/settings.ts";
import type { WorkflowState } from "@/integrations/issues/types.ts";
import type { Project, WorkflowUpdate } from "@/integrations/projects/types.ts";

/** Distinguish the Started type from the default state named In progress. */
export function workflowTypeLabel(type: WorkflowState["type"]) {
  return type === "started" ? humanise(type) : stateTypeLabel(type);
}

export interface Edit {
  readonly version: number;
  readonly id: string | null;
  readonly type: WorkflowState["type"];
  readonly name: string;
  readonly makeDefault: boolean;
  readonly position: number;
  readonly remove: boolean;
  readonly replacement: string;
}

/** Keep all existing IDs and types. Positions are relative to siblings only. */
export function editedStates(
  states: readonly WorkflowState[],
  edit: Edit,
): WorkflowUpdate["states"] {
  const remaining = states.flatMap(({ id, name, type, isDefault }) =>
    id === edit.id
      ? []
      : [
          {
            id,
            name,
            type,
            isDefault: !edit.makeDefault && isDefault,
          },
        ],
  );

  const siblings: WorkflowUpdate["states"] = remaining.filter(
    (state) => state.type === edit.type,
  );

  siblings.splice(edit.position, 0, {
    id: edit.id,
    name: edit.name.trim(),
    type: edit.type,
    isDefault: edit.makeDefault,
  });

  return [
    ...remaining.filter((state) => state.type !== edit.type),
    ...siblings,
  ];
}

export interface EditorProps {
  readonly project: Project;
  readonly editable: boolean;
  readonly edit: Edit | null;
  readonly write: ReturnType<typeof useSettingsChange>;
  readonly onChange: (change: Edit | null) => void;
}
