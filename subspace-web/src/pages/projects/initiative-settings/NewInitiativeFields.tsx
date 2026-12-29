import { useId } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import type { Initiative } from "@/integrations/initiatives/types.ts";
import type { useInitiativeOwners } from "./use-initiative-owners.ts";

function focusName(input: HTMLInputElement | null) {
  input?.focus();
}

export interface NewInitiativeValues {
  readonly name: string;
  readonly owner: string;
  readonly parent: string;
}

export function NewInitiativeFields({
  pending,
  directoryReady,
  people,
  parents,
  ownerAvailable,
  parentAvailable,
  values: { name, owner, parent },
  onChange,
}: {
  readonly pending: boolean;
  readonly directoryReady: boolean;
  readonly people: ReturnType<typeof useInitiativeOwners>;
  readonly parents: readonly Initiative[];
  readonly ownerAvailable: boolean;
  readonly parentAvailable: boolean;
  readonly values: NewInitiativeValues;
  readonly onChange: (changes: Partial<NewInitiativeValues>) => void;
}) {
  const id = useId();

  const ownerUnavailable =
    people.data !== undefined && owner !== "" && !ownerAvailable;

  const parentUnavailable = directoryReady && !parentAvailable;

  return (
    <fieldset disabled={pending} className="min-w-0 space-y-3">
      <FormField id={id} label="Initiative name">
        <Input
          ref={focusName}
          required
          id={id}
          value={name}
          maxLength={120}
          onChange={(event) => {
            onChange({ name: event.target.value });
          }}
        />
      </FormField>
      <FormField id={`${id}-owner`} label="Owner">
        <NativeSelect
          required
          id={`${id}-owner`}
          value={owner}
          aria-describedby={
            ownerUnavailable ? `${id}-owner-unavailable` : undefined
          }
          onChange={(event) => {
            onChange({ owner: event.target.value });
          }}
        >
          <option value="">
            {people.isPending ? "Loading people…" : "Choose an owner"}
          </option>
          {owner !== "" && !ownerAvailable ? (
            <option value={owner} disabled>
              {ownerUnavailable ? "Unavailable owner" : "Current owner"}
            </option>
          ) : null}
          {people.data?.map((person) => (
            <option key={person.id} value={person.id}>
              {person.displayName}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {ownerUnavailable ? (
        <p id={`${id}-owner-unavailable`} className="text-sm">
          The selected owner is unavailable. Choose another owner.
        </p>
      ) : null}
      <RefreshNotice failed={people.isRefetchError} />
      {people.data === undefined && people.isError ? (
        <p role="alert">
          Could not load owners.{" "}
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              void people.refetch();
            }}
          >
            Retry
          </Button>
        </p>
      ) : null}
      <FormField id={`${id}-parent`} label="Parent initiative">
        <NativeSelect
          id={`${id}-parent`}
          value={parent}
          aria-describedby={
            parentUnavailable ? `${id}-parent-unavailable` : undefined
          }
          onChange={(event) => {
            onChange({ parent: event.target.value });
          }}
        >
          <option value="">No parent</option>
          {parentAvailable ? null : (
            <option value={parent} disabled>
              {parentUnavailable ? "Unavailable parent" : "Selected parent"}
            </option>
          )}
          {parents.map((item) => (
            <option value={item.id} key={item.id}>
              {[...item.path.map((part) => part.name), item.name].join(" / ")}
            </option>
          ))}
        </NativeSelect>
      </FormField>
      {parentUnavailable ? (
        <p id={`${id}-parent-unavailable`} className="text-sm">
          The selected parent is unavailable. Choose another parent or select No
          parent.
        </p>
      ) : null}
    </fieldset>
  );
}
