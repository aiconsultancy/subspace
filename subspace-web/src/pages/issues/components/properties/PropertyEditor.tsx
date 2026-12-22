import { useId } from "react";

import { Button } from "@/components/ui/button.tsx";
import { properties, sameDraft } from "@/pages/issues/properties.ts";

import { PropertyControl } from "./PropertyControl.tsx";
import { confirmTypeChange } from "./use-property-editor.ts";

import type { PropertyChoices } from "./use-property-choices.ts";
import type { PropertyEditorState } from "./use-property-editor.ts";
import type { PropertyField } from "@/pages/issues/properties.ts";
import type { IssueDetail } from "@/integrations/issues/types.ts";

export interface PropertyEditorProps {
  readonly field: PropertyField;
  readonly issue: IssueDetail;
  readonly editing: NonNullable<PropertyEditorState["editing"]>;
  readonly editor: PropertyEditorState;
  readonly choices: PropertyChoices;
}

/** Enter commits a typed date or confirms a save. Escape ends an idle edit. */
export function PropertyEditor({
  field,
  issue,
  editing,
  editor,
  choices,
}: PropertyEditorProps) {
  const errorId = useId();
  const lower = properties[field].label.toLocaleLowerCase("en-GB");
  const confirm = confirmTypeChange(field, editing.draft, issue);
  const manual = confirm || editing.error !== null;
  const saving = editing.pending !== null;
  const hint = field === "labels" && !manual ? "Autosave on" : null;
  const changed = !sameDraft(editing.draft, editing.start);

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
          !(event.target instanceof HTMLButtonElement) &&
          (!(event.target instanceof HTMLSelectElement) || (manual && changed))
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
      {confirm && issue.parent ? (
        <p className="text-xs text-muted-foreground">
          {`A tracker can't be a sub-issue, so saving takes it out of ${issue.parent.identifier}.`}
        </p>
      ) : null}
      {confirm && issue.estimate !== null ? (
        <p className="text-xs text-muted-foreground">
          Saving removes the estimate.
        </p>
      ) : null}
      {editing.error === null ? null : (
        <p id={errorId} role="alert" className="text-xs text-danger">
          {editing.error}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {manual ? (
          <Button
            size="sm"
            aria-label={`Save ${lower}`}
            disabled={saving || editing.conflict !== null || !changed}
            onClick={editor.handleSave}
          >
            Save
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          aria-label={
            changed && !saving ? `Discard ${lower} change` : `Close ${lower}`
          }
          disabled={saving}
          onMouseDown={(event) => {
            if (field === "dueDate") event.preventDefault();
          }}
          onClick={editor.handleDiscard}
        >
          {changed && !saving ? "Discard" : "Close"}
        </Button>
        <output className="text-xs text-muted-foreground">
          {saving ? "Saving…" : hint}
        </output>
      </div>
    </div>
  );
}
