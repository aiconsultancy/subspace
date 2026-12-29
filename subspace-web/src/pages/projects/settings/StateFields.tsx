import { FormField } from "@/components/patterns/FormField.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";
import { workOrder } from "@/pages/issues/workflow.ts";

import { workflowTypeLabel } from "./workflow-edit.ts";

import type { Edit } from "./workflow-edit.ts";
import type { WorkflowState } from "@/integrations/issues/types.ts";

function focusEditor(control: HTMLInputElement | HTMLSelectElement | null) {
  control?.focus();
}

export function StateFields({
  edit,
  onChange,
  states,
  busy,
  siblings,
  selected,
}: {
  readonly edit: Edit;
  readonly onChange: (edit: Edit) => void;
  readonly states: readonly WorkflowState[];
  readonly busy: boolean;
  readonly siblings: readonly WorkflowState[];
  readonly selected: WorkflowState | undefined;
}) {
  return edit.remove ? (
    <FormField
      id="replacement"
      label={`Replacement for ${edit.name}`}
      help="Move issues to this state before removal. Trackers stay within their original state type."
    >
      <NativeSelect
        ref={focusEditor}
        id="replacement"
        aria-describedby="replacement-help"
        value={edit.replacement}
        disabled={busy}
        onChange={(event) => {
          onChange({ ...edit, replacement: event.target.value });
        }}
      >
        <option value="">Choose a replacement</option>
        {states
          .filter((state) => state.id !== edit.id)
          .map((state) => (
            <option key={state.id} value={state.id}>
              {state.name}
            </option>
          ))}
      </NativeSelect>
    </FormField>
  ) : (
    <fieldset disabled={busy} className="grid min-w-0 gap-3 sm:grid-cols-2">
      <FormField id="state-name" label="State name">
        <Input
          ref={focusEditor}
          id="state-name"
          maxLength={120}
          value={edit.name}
          onChange={(event) => {
            onChange({ ...edit, name: event.target.value });
          }}
        />
      </FormField>
      <FormField id="state-type" label="State type">
        <NativeSelect
          id="state-type"
          value={edit.type}
          disabled={edit.id !== null}
          onChange={(event) => {
            const type = workOrder.find((item) => item === event.target.value);

            if (type)
              onChange({
                ...edit,
                type,
                makeDefault: false,
                position: 0,
              });
          }}
        >
          {workOrder.map((type) => (
            <option key={type} value={type}>
              {workflowTypeLabel(type)}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {siblings.length > 0 ? (
        <FormField id="position" label="Position within type">
          <NativeSelect
            id="position"
            value={edit.position}
            onChange={(event) => {
              onChange({
                ...edit,
                position: Number(event.target.value),
              });
            }}
          >
            <option value={0}>First</option>
            {siblings.map((state, index) => (
              <option key={state.id} value={index + 1}>
                After {state.name}
              </option>
            ))}
          </NativeSelect>
        </FormField>
      ) : null}
      {["triage", "backlog", "unstarted"].includes(edit.type) ? (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={edit.makeDefault}
            disabled={selected?.isDefault}
            onChange={(event) => {
              onChange({ ...edit, makeDefault: event.target.checked });
            }}
          />
          Default for new issues
        </label>
      ) : null}
    </fieldset>
  );
}
