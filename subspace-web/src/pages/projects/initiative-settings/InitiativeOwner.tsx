import { useId, useRef, useState } from "react";

import { ConfirmDialog } from "@/components/patterns/ConfirmDialog.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { DraftActions } from "./DraftActions.tsx";
import { useInitiativeDraft } from "./use-initiative-draft.ts";

import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";
import type { UserChoice } from "@/integrations/people/types.ts";

export function InitiativeOwner({
  initiative,
  people,
  directoryReady,
}: {
  readonly initiative: InitiativeDetail;
  readonly people: readonly UserChoice[];
  readonly directoryReady: boolean;
}) {
  const id = useId();
  const picker = useRef<HTMLSelectElement>(null);
  const draft = useInitiativeDraft<{ ownerId: string }>(initiative);
  const [confirming, setConfirming] = useState(false);
  const ownerId = draft.values?.ownerId ?? "";
  const eligible = people.filter((person) => person.id !== initiative.ownerId);
  const next = eligible.find((person) => person.id === ownerId);
  const ownerName = initiative.ownerName ?? "Unavailable";
  const blocked = !directoryReady || draft.denied || next === undefined;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();

        if (!blocked && !draft.pending && !draft.stale && !draft.conflict)
          setConfirming(true);
      }}
    >
      <div>
        <h3 className="text-sm font-semibold text-strong">Initiative owner</h3>
        <p className="break-words text-sm">
          {ownerName}
          {initiative.ownerName !== null && !initiative.ownerAvailable
            ? " (unavailable)"
            : ""}
        </p>
      </div>
      <FormField id={id} label="New owner" className="max-w-sm">
        <NativeSelect
          ref={picker}
          id={id}
          value={ownerId}
          disabled={!directoryReady || draft.pending || draft.denied}
          onChange={(event) => {
            draft.edit({ ownerId: event.target.value });
          }}
        >
          <option value="">Choose an organisation member</option>
          {ownerId && !next ? (
            <option value={ownerId} disabled>
              Selection unavailable
            </option>
          ) : null}
          {eligible.map(({ id: personId, displayName }) => (
            <option key={personId} value={personId}>
              {displayName}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      <DraftActions
        draft={draft.denied ? { ...draft, values: undefined } : draft}
        label="Transfer ownership"
        latest={<p>{ownerName}</p>}
        blocked={blocked}
      />
      <ConfirmDialog
        open={confirming}
        question={`Transfer ownership to ${next?.displayName ?? "this member"}?`}
        description="The current owner will lose the permissions that come with ownership. This may remove their access to the initiative and its projects."
        confirm="Transfer ownership"
        cancel="Cancel"
        busy={blocked || draft.stale || draft.conflict}
        onCancel={() => {
          setConfirming(false);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          picker.current?.focus();
        }}
        onConfirm={() => {
          if (next)
            draft.save((version) => ({
              kind: "details",
              body: { ownerId: next.id, version },
            }));
          setConfirming(false);
        }}
      />
    </form>
  );
}
