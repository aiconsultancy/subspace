import { useId } from "react";

import { Button } from "@/components/ui/button.tsx";
import { properties, sameDraft } from "@/integrations/issues/properties.ts";

import { PropertyControl } from "./PropertyControl.tsx";

import type { PropertyChoices } from "./use-property-choices.ts";
import type { PropertyEditorState } from "./use-property-editor.ts";
import type { PropertyField } from "@/integrations/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface PropertyEditorProps {
  readonly field: PropertyField;
  readonly issue: IssueDetail;
  readonly editing: NonNullable<PropertyEditorState["editing"]>;
  readonly editor: PropertyEditorState;
  readonly choices: PropertyChoices;
}

/** The type change's note when it takes the issue out of its tracker. */
function helpFor(field: PropertyField, draft: unknown, issue: IssueDetail) {
  if (field !== "type" || draft !== "tracker" || issue.parent === null)
    return null;

  return `A tracker can't be a sub-issue, so saving takes it out of ${issue.parent.identifier}.`;
}

/**
 * A property being edited in place: its control, a note, the error and
 * Save and Discard. Enter saves (not on a button); Escape discards.
 */
export function PropertyEditor({
  field,
  issue,
  editing,
  editor,
  choices,
}: PropertyEditorProps) {
  const errorId = useId();
  const lower = properties[field].label.toLocaleLowerCase("en-GB");
  const help = helpFor(field, editing.draft, issue);

  return (
    // Keys bubble here from the control and buttons inside; the buttons are the accessible way.
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions
    <div
      className="grid gap-2"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          editor.handleDiscard();

          return;
        }

        if (
          event.key === "Enter" &&
          !(event.target instanceof HTMLButtonElement)
        ) {
          event.preventDefault();
          editor.handleSave();
        }
      }}
    >
      <PropertyControl
        field={field}
        issue={issue}
        editing={editing}
        errorId={errorId}
        choices={choices}
        onChange={editor.handleDraftChange}
      />
      {help === null ? null : (
        <p className="text-xs text-muted-foreground">{help}</p>
      )}
      {editing.error === null ? null : (
        <p id={errorId} role="alert" className="text-xs text-danger">
          {editing.error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          aria-label={`Save ${lower}`}
          disabled={editing.saving || sameDraft(editing.draft, editing.start)}
          onClick={editor.handleSave}
        >
          {editing.saving ? "Saving…" : "Save"}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          aria-label={`Discard ${lower} change`}
          disabled={editing.saving}
          onClick={editor.handleDiscard}
        >
          Discard
        </Button>
      </div>
    </div>
  );
}
