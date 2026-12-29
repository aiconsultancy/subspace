import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Panel } from "@/components/patterns/Panel.tsx";
import { Button } from "@/components/ui/button.tsx";
import { useCreateInitiative } from "@/integrations/initiatives/settings.ts";
import { toApiError } from "@/lib/api/errors.ts";

import { NewInitiativeFields } from "./NewInitiativeFields.tsx";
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
  const navigate = useNavigate();
  const people = useInitiativeOwners();
  const write = useCreateInitiative();

  const [values, setValues] = useState({
    name: "",
    owner: ownerId,
    parent: "",
  });

  const { name, owner, parent } = values;

  const parents = initiatives.filter(
    (item) =>
      item.level < 5 &&
      !item.archived &&
      !item.ancestorArchived &&
      (item.status === "active" || item.status === "planned"),
  );

  const ownerAvailable =
    people.data?.some((person) => person.id === owner) ?? false;

  const parentAvailable =
    parent === "" || parents.some((item) => item.id === parent);

  const ready =
    (parent === "" || directoryReady) &&
    !write.isPending &&
    name.trim() !== "" &&
    ownerAvailable &&
    parentAvailable;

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
        <NewInitiativeFields
          pending={write.isPending}
          directoryReady={directoryReady}
          people={people}
          parents={parents}
          ownerAvailable={ownerAvailable}
          parentAvailable={parentAvailable}
          values={values}
          onChange={(changes) => {
            setValues((current) => ({ ...current, ...changes }));
          }}
        />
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
