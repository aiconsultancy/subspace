import { useEffect, useId, useRef, useState } from "react";

import { DiscardDialog } from "@/components/patterns/DiscardDialog.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { describedBy, invalidWith } from "@/components/patterns/field-aria.ts";
import { useDiscardGuard } from "@/components/patterns/use-discard-guard.ts";
import { Button } from "@/components/ui/button.tsx";
import { Textarea } from "@/components/ui/input.tsx";
import { todoTextError } from "@/lib/todo-text.ts";

import { useTodoEdit } from "./use-todo-edit.ts";

import type { IssueTodo } from "@/integrations/issues/types.ts";

export interface TodoEditorProps {
  readonly identifier: string;
  readonly issueKey: string;
  readonly original: IssueTodo;
  readonly current: IssueTodo | undefined;
  readonly onClose: () => void;
}

/** Edits one checklist item, keeping the draft through refreshes and refused writes. */
export function TodoEditor({
  identifier,
  issueKey,
  original,
  current,
  onClose,
}: TodoEditorProps) {
  const [draft, setDraft] = useState<string>();

  const field = useRef<HTMLTextAreaElement>(null);
  const id = useId();

  const input = draft ?? original.text;
  const text = input.trim();
  const dirty = text !== original.text;
  const guard = useDiscardGuard({ dirty, onClose });

  const edit = useTodoEdit(
    identifier,
    issueKey,
    original.version,
    current,
    onClose,
  );

  const error =
    current === undefined ? null : (edit.fieldProblem ?? todoTextError(input));

  const canSubmit =
    draft !== undefined &&
    current !== undefined &&
    text !== current.text &&
    error === null &&
    !edit.awaitingRefresh &&
    !edit.saving;

  useEffect(() => {
    field.current?.focus();
  }, []);

  const submit = async () => {
    if (!canSubmit) return;

    if (!(await edit.submit(text))) field.current?.focus();
  };

  const unavailable = current === undefined;
  const submitLabel = edit.changed ? "Apply draft" : "Save";

  return (
    // Escape closes the editor from any of its controls.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      aria-label="Edit to-do"
      className="flex min-w-0 flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing || guard.asking || edit.saving)
          return;

        if (event.key === "Escape") {
          event.preventDefault();
          guard.handleClose();
        }
      }}
    >
      {unavailable ? (
        <output className="block text-sm text-muted-foreground">
          This to-do can no longer be edited. You can copy your draft.
        </output>
      ) : null}
      {current && !edit.saving && (edit.changed || edit.awaitingRefresh) ? (
        <>
          <output className="block text-sm wrap-anywhere text-muted-foreground">
            <span className="block">
              {current.updatedBy
                ? `${current.updatedBy.displayName} changed this to-do.`
                : "Someone else changed this to-do."}
            </span>
            <span className="block">
              {edit.awaitingRefresh
                ? "The latest text has yet to load."
                : `Latest text: ${current.text}`}
            </span>
          </output>
          {edit.awaitingRefresh ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="self-start"
              onClick={edit.handleRefresh}
            >
              Refresh to-do
            </Button>
          ) : null}
        </>
      ) : null}
      <FormField
        id={id}
        label={unavailable ? "Unsaved to-do text" : "To-do text"}
        error={error}
      >
        <Textarea
          id={id}
          ref={field}
          rows={4}
          value={input}
          readOnly={unavailable || edit.saving}
          aria-invalid={invalidWith(error)}
          aria-describedby={describedBy(error && `${id}-error`)}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            edit.clearFieldProblem();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;

            event.preventDefault();

            if (!edit.changed) void submit();
          }}
        />
      </FormField>
      {edit.problem === null ? null : (
        <p role="alert" className="text-sm text-danger">
          {edit.problem}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {unavailable ? null : (
          <Button type="submit" size="sm" disabled={!canSubmit}>
            {edit.saving ? "Saving…" : submitLabel}
          </Button>
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={edit.saving}
          onClick={guard.handleClose}
        >
          {unavailable ? "Discard draft" : "Cancel"}
        </Button>
      </div>
      <DiscardDialog
        guard={guard}
        question="Discard your changes to this to-do?"
      />
    </form>
  );
}
