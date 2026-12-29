import { useEffect, useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectUsers } from "@/integrations/people/queries.ts";

import type { Option } from "./FilterSelect.tsx";
import type { UserChoice } from "@/integrations/people/types.ts";

function displayName(person: UserChoice) {
  return person.kind === "human"
    ? person.displayName
    : `${person.displayName} (agent)`;
}

function optionsWithSelection(
  offered: readonly UserChoice[],
  selected: readonly string[] | undefined,
  names: ReadonlyMap<string, string>,
): readonly Option[] {
  const named = offered.map((person) => ({
    value: person.id,
    label: displayName(person),
  }));

  const present = new Set(["me", "none", ...offered.map(({ id }) => id)]);
  const missing = selected?.filter((id) => !present.has(id)) ?? [];

  return [
    ...named,
    ...missing.map((value, index) => ({
      value,
      label:
        names.get(value) ??
        (missing.length === 1
          ? "Selected person"
          : `Selected person ${index + 1}`),
    })),
  ];
}

/** Keep selected names across project switches while the current access holds. */
export function usePeopleFilterOptions(
  projectKeys: readonly string[],
  enabled: boolean,
  assignee: readonly string[] | undefined,
  owner: readonly string[] | undefined,
) {
  const { accessResets } = useServices();
  const { me } = useIdentity();
  const users = useProjectUsers(projectKeys, enabled);

  const [remembered, setRemembered] = useState<ReadonlyMap<string, string>>(
    () => new Map(),
  );

  const names = new Map(
    users.map((person) => [person.id, displayName(person)]),
  );

  useEffect(
    () =>
      accessResets.register(() => {
        setRemembered(new Map());
      }),
    [accessResets],
  );

  const selectedNames = new Map<string, string>();

  for (const id of [...(assignee ?? []), ...(owner ?? [])]) {
    const name = names.get(id) ?? remembered.get(id);

    if (name !== undefined) selectedNames.set(id, name);
  }

  // Only an actual selection or label change needs to update the cache.
  if (
    selectedNames.size !== remembered.size ||
    [...selectedNames].some(([id, name]) => remembered.get(id) !== name)
  )
    setRemembered(selectedNames);

  const available = users
    .filter(({ id }) => id !== me.userId)
    .toSorted((a, b) => a.displayName.localeCompare(b.displayName));

  return {
    assignees: optionsWithSelection(available, assignee, selectedNames),
    owners: optionsWithSelection(
      available.filter(({ kind }) => kind === "human"),
      owner,
      selectedNames,
    ),
  };
}
