import { Link, useNavigate } from "@tanstack/react-router";
import { useId, useState } from "react";

import { FormField } from "@/components/patterns/FormField.tsx";
import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";
import { useCreateInitiative } from "@/integrations/initiatives/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { useInitiativeOwners } from "./use-initiative-owners.ts";

import type { Initiative } from "@/integrations/initiatives/types.ts";

export function NewInitiative({
  initiatives,
  ownerId,
  directoryReady,
}: {
  readonly initiatives: readonly Initiative[];
  readonly ownerId: string;
  readonly directoryReady: boolean;
}) {
  const id = useId();
  const navigate = useNavigate();
  const people = useInitiativeOwners();
  const write = useCreateInitiative();
  const [name, setName] = useState("");
  const [owner, setOwner] = useState(ownerId);
  const [parent, setParent] = useState("");

  const parents = initiatives.filter(
    (item) =>
      item.level < 5 &&
      !item.archived &&
      !item.ancestorArchived &&
      (item.status === "active" || item.status === "planned"),
  );

  const ready =
    directoryReady &&
    !write.isPending &&
    !people.isError &&
    name.trim() !== "" &&
    people.data?.some((person) => person.id === owner) &&
    (parent === "" || parents.some((item) => item.id === parent));

  return (
    <Panel title="New initiative" headingLevel={2} className="mb-4 max-w-xl">
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();

          if (!ready) return;

          write.mutate(
            { name: name.trim(), ownerId: owner, parentId: parent || null },
            {
              onSuccess: (saved) => {
                void navigate({
                  to: "/initiatives/$id",
                  params: { id: saved.id },
                  replace: true,
                });
              },
            },
          );
        }}
      >
        <fieldset disabled={write.isPending} className="min-w-0 space-y-3">
          <FormField id={id} label="Initiative name">
            <Input
              required
              id={id}
              value={name}
              maxLength={120}
              onChange={(event) => {
                setName(event.target.value);
              }}
            />
          </FormField>
          <FormField id={`${id}-owner`} label="Owner">
            <NativeSelect
              required
              id={`${id}-owner`}
              value={owner}
              onChange={(event) => {
                setOwner(event.target.value);
              }}
            >
              <option value="">
                {people.isPending ? "Loading people…" : "Choose an owner"}
              </option>
              {people.data?.map((person) => (
                <option key={person.id} value={person.id}>
                  {person.displayName}
                </option>
              ))}
            </NativeSelect>
          </FormField>
          {people.isError ? (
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
              disabled={!directoryReady}
              onChange={(event) => {
                setParent(event.target.value);
              }}
            >
              <option value="">No parent</option>
              {parents.map((item) => (
                <option value={item.id} key={item.id}>
                  {[...item.path.map((part) => part.name), item.name].join(
                    " / ",
                  )}
                </option>
              ))}
            </NativeSelect>
          </FormField>
        </fieldset>
        {write.error ? (
          <p role="alert">
            {toApiError(write.error).problem?.detail ??
              "Could not create the initiative. Try again."}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="submit" disabled={!ready}>
            {write.isPending ? "Creating…" : "Create initiative"}
          </Button>
          {write.isPending ? null : (
            <Button size="sm" variant="outline" asChild>
              <Link to="/initiatives" search={{ create: undefined }} replace>
                Cancel
              </Link>
            </Button>
          )}
        </div>
      </form>
    </Panel>
  );
}
