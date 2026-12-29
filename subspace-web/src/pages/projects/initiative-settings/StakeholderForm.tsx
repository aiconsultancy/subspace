import { useEffect, useId, useRef, useState } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { useInitiativeSetting } from "./initiative-draft-context.ts";

import type {
  NewStakeholder,
  Stakeholder,
} from "@/integrations/initiatives/types.ts";
import type { UserChoice } from "@/integrations/people/types.ts";

const fields = [
  ["name", "Name", 120],
  ["role", "Role", 120],
  ["slackHandle", "Slack handle", 255],
  ["teamsHandle", "Teams handle", 255],
] as const;

export function StakeholderForm({
  original,
  people,
  directoryReady,
  pending,
  blocked,
  onSave,
  onCancel,
}: {
  readonly original: Stakeholder | undefined;
  readonly people: readonly UserChoice[];
  readonly directoryReady: boolean;
  readonly pending: boolean;
  readonly blocked: boolean;
  readonly onSave: (value: NewStakeholder) => void;
  readonly onCancel: () => void;
}) {
  const id = useId();
  const [missingContact, setMissingContact] = useState(false);
  const [inputs, setInputs] = useInitiativeSetting("stakeholderInputs");
  const linkedId = inputs?.userId ?? original?.userId ?? "";
  const first = useRef<HTMLInputElement>(null);

  useEffect(() => first.current?.focus(), []);

  return (
    <form
      aria-label={original ? "Edit stakeholder" : "Add stakeholder"}
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();

        if (blocked || pending) return;

        const form = new FormData(event.currentTarget);

        function value(name: string) {
          const field = form.get(name);

          return typeof field === "string" ? field.trim() : "";
        }

        const slackHandle = value("slackHandle") || null;
        const teamsHandle = value("teamsHandle") || null;

        setMissingContact(!slackHandle && !teamsHandle);

        if ((!slackHandle && !teamsHandle) || !value("name") || !value("role"))
          return;

        onSave({
          name: value("name"),
          role: value("role"),
          slackHandle,
          teamsHandle,
          userId: linkedId || null,
        });
      }}
    >
      <fieldset
        disabled={blocked || pending}
        className="grid min-w-0 gap-3 sm:grid-cols-2"
      >
        {fields.map(([name, label, maxLength]) => (
          <FormField key={name} id={`${id}-${name}`} label={label}>
            <Input
              ref={name === "name" ? first : undefined}
              id={`${id}-${name}`}
              name={name}
              value={inputs?.[name] ?? original?.[name] ?? ""}
              onChange={(event) => {
                setInputs({ ...inputs, [name]: event.target.value });
              }}
              maxLength={maxLength}
              required={name === "name" || name === "role"}
              pattern={
                name === "name" || name === "role"
                  ? String.raw`.*\S.*`
                  : undefined
              }
              aria-invalid={
                missingContact &&
                (name === "slackHandle" || name === "teamsHandle")
              }
              aria-describedby={
                name === "slackHandle" || name === "teamsHandle"
                  ? `${id}-contact`
                  : undefined
              }
            />
          </FormField>
        ))}
        <p
          id={`${id}-contact`}
          role={missingContact ? "alert" : undefined}
          className="text-xs text-muted-foreground sm:col-span-2"
        >
          Enter at least one Slack or Teams handle.
        </p>
        <FormField id={`${id}-user`} label="Linked person (optional)">
          <NativeSelect
            id={`${id}-user`}
            value={linkedId}
            disabled={!directoryReady}
            onChange={(event) => {
              setInputs({ ...inputs, userId: event.target.value });
            }}
          >
            <option value="">No linked person</option>
            {linkedId &&
            !people.some(({ id: personId }) => personId === linkedId) ? (
              <option value={linkedId}>Current person unavailable</option>
            ) : null}
            {people.map(({ id: personId, displayName }) => (
              <option key={personId} value={personId}>
                {displayName}
              </option>
            ))}
          </NativeSelect>
        </FormField>
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={blocked || pending}>
          Save stakeholder
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={pending}
          onClick={onCancel}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}
