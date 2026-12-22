import { useId } from "react";

import { Button } from "@/components/ui/button.tsx";
import { properties, sameDraft } from "@/pages/issues/properties.ts";

import { PropertyControl } from "./PropertyControl.tsx";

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
  const property = properties[field];
  const lower = property.label.toLocaleLowerCase("en-GB");
  const confirm = property.confirm?.(editing.draft, issue) === true;
  const manual = confirm || editing.error !== null;
  const saving = editing.pending !== null;
  const date = property.control === "date";
  const discard = manual || date;
  const showHelp = !manual && !saving;
  const changed = !sameDraft(editing.draft, editing.start);

  return (
    // Escape and Enter bubble from the controls inside this form.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      className="grid gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        editor.handleSave();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;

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
          event.currentTarget.requestSubmit();
        }
      }}
    >
      <PropertyControl
        field={field}
        issue={issue}
        editing={editing}
        errorId={errorId}
        choices={choices}
        onChange={editor.handleChange}
        onDateDraft={editor.handleDateDraft}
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
            type="submit"
          >
            Save
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          type="button"
          aria-label={discard ? `Discard ${lower} change` : `Close ${lower}`}
          disabled={saving}
          onMouseDown={(event) => {
            if (date) event.preventDefault();
          }}
          onClick={editor.handleDiscard}
        >
          {discard ? "Discard" : "Close"}
        </Button>
        {saving ? (
          <output className="text-xs text-muted-foreground">Saving…</output>
        ) : null}
        {showHelp && property.control === "labels" ? (
          <span className="text-xs text-muted-foreground">Autosave on</span>
        ) : null}
      </div>
      {showHelp && date ? (
        <p className="text-xs text-muted-foreground">
          Press Enter or leave the field to save.
        </p>
      ) : null}
    </form>
  );
}
