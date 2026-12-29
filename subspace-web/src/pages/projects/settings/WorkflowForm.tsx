import { Callout } from "@/components/patterns/Callout.tsx";
import { Button } from "@/components/ui/button.tsx";

import { editedStates } from "./workflow-edit.ts";
import { StateFields } from "./StateFields.tsx";

import type { WorkflowState } from "@/integrations/issues/types.ts";
import type { Edit, EditorProps } from "./workflow-edit.ts";

export function WorkflowForm({
  edit,
  onChange,
  project,
  write,
  states,
  busy,
}: Omit<EditorProps, "edit" | "editable"> & {
  readonly edit: Edit;
  readonly states: readonly WorkflowState[];
  readonly busy: boolean;
}) {
  const stale = edit.version !== project.version;
  const selected = states.find((state) => state.id === edit.id);

  const siblings = states.filter(
    (item) => item.type === edit.type && item.id !== edit.id,
  );

  const missing = edit.id !== null && !selected;

  const canRemove =
    edit.remove &&
    siblings.length > 0 &&
    !selected?.isDefault &&
    states.some(
      (state) => state.id === edit.replacement && state.id !== edit.id,
    );

  const canSave = edit.remove ? canRemove : Boolean(edit.name.trim());

  function save() {
    if (busy || stale || missing || !canSave) return;

    const done = {
      onSuccess: () => {
        onChange(null);
      },
    };

    if (edit.remove && edit.id)
      write.mutate(
        {
          kind: "remove",
          stateId: edit.id,
          query: {
            version: String(edit.version),
            replacementStateId: edit.replacement,
          },
        },
        done,
      );
    else
      write.mutate(
        {
          kind: "workflow",
          body: { version: edit.version, states: editedStates(states, edit) },
        },
        done,
      );
  }

  return (
    <>
      <StateFields
        edit={edit}
        states={states}
        selected={selected}
        siblings={siblings}
        busy={busy}
        onChange={onChange}
      />
      {stale && !write.isPending ? (
        <Callout tone="warning">
          This project changed. Review the refreshed workflow above.
          {missing ? null : (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => {
                write.reset();
                onChange({
                  ...edit,
                  version: project.version,
                  position: Math.min(edit.position, siblings.length),
                  makeDefault: edit.makeDefault || selected?.isDefault === true,
                  replacement: "",
                });
              }}
            >
              Keep my edits
            </Button>
          )}
        </Callout>
      ) : null}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={busy || stale || missing || !canSave}
          variant={edit.remove ? "destructive" : "default"}
          onClick={save}
        >
          {edit.remove ? "Remove state" : "Save state"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={write.isPending}
          onClick={() => {
            write.reset();
            onChange(null);
          }}
        >
          Cancel
        </Button>
      </div>
    </>
  );
}
