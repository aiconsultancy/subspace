import {
  describedBy,
  inputClass,
  labelClass,
} from "@/pages/decisions/field-styles.ts";
import { lifecycleChanged } from "@/pages/decisions/lifecycle.ts";
import { useDecisionAssignees } from "@/integrations/people/queries.ts";
import { useUpdateDecision } from "@/integrations/decisions/mutations.ts";
import { useEditor } from "@/pages/decisions/use-editor.ts";
import { sortByName } from "@/integrations/identity/identity.ts";

import { EditorButtons } from "./EditorButtons.tsx";
import { FieldError } from "./FieldError.tsx";

import { useRef, useState } from "react";

import type { EditorProps } from "@/pages/decisions/use-editor.ts";

/** Change assignment: anyone who may answer here, or open to eligible people. */
export function AssignmentEditor(props: EditorProps) {
  const { decision, reference, version, onSaved, onCancel } = props;
  const people = useDecisionAssignees(decision.projectKey, true);
  const update = useUpdateDecision(reference);
  const [value, setValue] = useState(decision.assigneeId ?? "");

  const field = useRef<HTMLSelectElement>(null);

  const editor = useEditor(field, props, ["assigneeId"], lifecycleChanged);

  const saving = update.isPending;

  const choices = sortByName(
    (people.data ?? []).map((person) => ({
      id: person.id,
      name: person.displayName,
    })),
  );

  const current = decision.assignee;

  if (current && !choices.some((person) => person.id === current.userId))
    choices.unshift({ id: current.userId, name: current.displayName });

  const failed = people.isError ? "The people list could not be loaded." : null;
  const message = editor.fieldError ?? failed;

  return (
    <form
      noValidate
      aria-busy={saving}
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();

        if (saving || editor.stale()) return;

        editor.clear();
        update.mutate(
          { version, assigneeId: value === "" ? null : value },
          {
            onSuccess: () => {
              onSaved("Decision assignment updated.");
            },
            onError: editor.fail,
          },
        );
      }}
    >
      <label htmlFor="decision-assignee" className={labelClass}>
        Assign to
      </label>
      <select
        ref={field}
        id="decision-assignee"
        className={inputClass}
        value={value}
        disabled={saving}
        aria-busy={people.isPending}
        aria-invalid={editor.fieldError === null ? undefined : true}
        aria-describedby={describedBy(
          message !== null && "decision-assignee-error",
        )}
        onChange={(event) => {
          setValue(event.target.value);
          editor.clear();
        }}
      >
        <option value="">Open to eligible people</option>
        {choices.map((person) => (
          <option key={person.id} value={person.id}>
            {person.name}
          </option>
        ))}
      </select>
      {message === null ? null : (
        <FieldError id="decision-assignee-error">{message}</FieldError>
      )}
      {editor.formError === null ? null : (
        <p role="alert" className="text-[13px] text-danger">
          {editor.formError}
        </p>
      )}
      <EditorButtons
        save="Save assignment"
        disabled={saving || people.isPending}
        onCancel={onCancel}
      />
    </form>
  );
}
