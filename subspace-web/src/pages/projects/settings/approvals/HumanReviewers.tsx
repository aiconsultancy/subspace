import { FormField } from "@/components/patterns/FormField.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { maxApprovers, reviewerName } from "./policy.ts";

import type {
  ApprovalCandidate,
  Project,
} from "@/integrations/projects/types.ts";
import type { Reviewers } from "./policy.ts";

const labels = {
  open: "Any eligible person",
  single: "One named approver",
  any: "Any of the selected people",
  all: "All selected people",
};

export function HumanReviewers({
  selection,
  candidates,
  modes,
  editable,
  onChange,
}: {
  readonly selection: Reviewers;
  readonly candidates: readonly ApprovalCandidate[];
  readonly modes: Project["humanApprovalRuleModes"];
  readonly editable: boolean;
  readonly onChange: (selection: Reviewers) => void;
}) {
  const { mode, people } = selection;
  const choices: Reviewers["mode"][] = ["open", "single", ...(modes ?? [])];
  const available = candidates.map((person) => person.userId);
  const ids = [...new Set([...available, ...people])];
  const multi = mode === "any" || mode === "all";

  return (
    <>
      <FormField id="approval-method" label="Who must approve">
        <NativeSelect
          id="approval-method"
          disabled={!editable}
          value={mode}
          onChange={(event) => {
            const selected = choices.find(
              (choice) => choice === event.target.value,
            );

            if (!selected) return;
            const named = selected === "single" ? people.slice(0, 1) : people;
            onChange({
              mode: selected,
              people: selected === "open" ? [] : named,
            });
          }}
        >
          {choices.includes(mode) ? null : (
            <option disabled value={mode}>
              {labels[mode]}
            </option>
          )}
          {choices.map((choice) => (
            <option key={choice} value={choice}>
              {labels[choice]}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {mode === "single" ? (
        <FormField id="named-approver" label="Named approver">
          <NativeSelect
            id="named-approver"
            disabled={!editable}
            value={people[0] ?? ""}
            onChange={(event) => {
              onChange({ mode, people: [event.target.value] });
            }}
          >
            <option value="" disabled>
              Choose a person
            </option>
            {ids.map((id) => (
              <option key={id} value={id} disabled={!available.includes(id)}>
                {reviewerName(candidates, id)}
              </option>
            ))}
          </NativeSelect>
        </FormField>
      ) : null}
      {multi ? (
        <fieldset
          className="grid gap-2 sm:grid-cols-2"
          disabled={!editable || !choices.includes(mode)}
        >
          <legend className="mb-2 text-sm font-medium">
            Approvers · {people.length} of {maxApprovers} selected
          </legend>
          {ids.map((id) => {
            const checked = people.includes(id);

            return (
              <label key={id} className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={checked}
                  disabled={!checked && people.length >= maxApprovers}
                  onChange={() => {
                    onChange({
                      mode,
                      people: checked
                        ? people.filter((person) => person !== id)
                        : [...people, id],
                    });
                  }}
                />
                {reviewerName(candidates, id)}
              </label>
            );
          })}
        </fieldset>
      ) : null}
    </>
  );
}
