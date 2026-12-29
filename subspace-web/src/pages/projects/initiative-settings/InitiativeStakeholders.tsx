import { useRef, useState } from "react";

import { Callout } from "@/components/patterns/Callout.tsx";
import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  sameStakeholder,
  stakeholderEdits,
} from "@/integrations/initiatives/stakeholders.ts";

import { StakeholderForm } from "./StakeholderForm.tsx";
import { useInitiativeWrites } from "./initiative-draft-context.ts";
import { useStakeholderFormDraft } from "./use-stakeholder-form-draft.ts";

import type { StakeholderWriteResult } from "@/integrations/initiatives/stakeholders.ts";
import type {
  InitiativeDetail,
  NewStakeholder,
  Stakeholder,
} from "@/integrations/initiatives/types.ts";
import type { UserChoice } from "@/integrations/people/types.ts";

export function InitiativeStakeholders({
  initiative,
  people,
  directoryReady,
}: {
  readonly initiative: InitiativeDetail;
  readonly people: readonly UserChoice[];
  readonly directoryReady: boolean;
}) {
  const [removing, setRemoving] = useState<Stakeholder | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const write = useInitiativeWrites().stakeholder;

  const { editing, open, close, denied, errorText } = useStakeholderFormDraft(
    write.error,
  );

  const original = editing === "new" ? undefined : editing;
  const current = initiative.stakeholders.find(({ id }) => id === original?.id);

  const changed =
    write.data === "changed" ||
    (original !== undefined &&
      (!current || !sameStakeholder(original, current)));

  function onSuccess(result: StakeholderWriteResult) {
    if (result === "changed") return;

    close();
    heading.current?.focus();
  }

  function save(value: NewStakeholder) {
    if (!original) {
      write.mutate({ kind: "add", body: value }, { onSuccess });

      return;
    }

    const body = stakeholderEdits(original, value);

    if (Object.keys(body).length > 0)
      write.mutate({ kind: "edit", original, body }, { onSuccess });
    else onSuccess("saved");
  }

  return (
    <div className="flex flex-col gap-3 border-t border-line pt-3">
      <div className="flex items-center justify-between gap-2">
        <h3
          ref={heading}
          tabIndex={-1}
          className="text-sm font-semibold text-strong"
        >
          Stakeholders
        </h3>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={write.isPending || denied || editing !== undefined}
          onClick={() => {
            write.reset();
            open("new");
          }}
        >
          Add stakeholder
        </Button>
      </div>
      {initiative.stakeholders.length === 0 ? (
        <p className="text-sm text-muted-foreground">No stakeholders yet.</p>
      ) : (
        <ul className="divide-y divide-line">
          {initiative.stakeholders.map((person) => (
            <li
              key={person.id}
              className="flex flex-wrap items-start justify-between gap-2 py-2"
            >
              <div className="min-w-0 break-words text-sm">
                <p className="font-medium text-strong">{person.name}</p>
                <p className="text-muted-foreground">{person.role}</p>
                {person.slackHandle ? (
                  <p>Slack · {person.slackHandle}</p>
                ) : null}
                {person.teamsHandle ? (
                  <p>Teams · {person.teamsHandle}</p>
                ) : null}
              </div>
              <div className="flex gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Edit ${person.name}`}
                  disabled={write.isPending || denied || editing !== undefined}
                  onClick={() => {
                    write.reset();
                    open(person);
                  }}
                >
                  Edit
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={`Remove ${person.name}`}
                  disabled={write.isPending || denied || editing !== undefined}
                  onClick={() => {
                    write.reset();
                    setRemoving(person);
                  }}
                >
                  Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {changed ? (
        <Callout tone="warning">
          This stakeholder changed. Review the current list before editing or
          removing them again.
        </Callout>
      ) : null}
      {errorText ? <Callout tone="error">{errorText}</Callout> : null}
      {write.data === "saved" ? <output>Stakeholders updated.</output> : null}
      {editing === undefined ? null : (
        <StakeholderForm
          original={original}
          people={people}
          directoryReady={directoryReady}
          pending={write.isPending}
          blocked={changed || denied}
          onSave={save}
          onCancel={() => {
            if (!denied) write.reset();
            close();
            heading.current?.focus();
          }}
        />
      )}
      <ConfirmDialog
        open={removing !== null}
        question={`Remove ${removing?.name ?? "stakeholder"}?`}
        description="This removes the stakeholder’s contact details from the initiative."
        cancel="Cancel"
        confirm="Remove stakeholder"
        onCancel={() => {
          setRemoving(null);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          heading.current?.focus();
        }}
        onConfirm={() => {
          if (removing) write.mutate({ kind: "remove", original: removing });
          setRemoving(null);
        }}
      />
    </div>
  );
}
