import { useState } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { useProjectUsers } from "@/integrations/people/queries.ts";

import type { UserChoice } from "@/integrations/people/types.ts";

function optionFor(person: UserChoice) {
  const { id, kind, displayName } = person;

  return {
    value: id,
    label: kind === "agent" ? `${displayName} (agent)` : displayName,
  };
}

/** Keep selected names across project switches while the current access holds. */
export function usePeopleFilterOptions(
  projectKeys: readonly string[],
  enabled: boolean,
  assignee: readonly string[] | undefined,
  owner: readonly string[] | undefined,
) {
  const { me } = useIdentity();
  const users = useProjectUsers(projectKeys, enabled);

  const [remembered, setRemembered] = useState<ReadonlyMap<string, UserChoice>>(
    () => new Map(),
  );

  useOnAccessChange(() => {
    setRemembered(new Map());
  });

  const selected = new Set([...(assignee ?? []), ...(owner ?? [])]);

  const next = new Map(
    users
      .filter(({ id }) => selected.has(id))
      .map((person) => [person.id, person]),
  );

  for (const [id, person] of remembered)
    if (selected.has(id) && !next.has(id)) next.set(id, person);

  if (
    next.size !== remembered.size ||
    [...next].some(([id, person]) => remembered.get(id) !== person)
  )
    setRemembered(next);

  const available = users
    .filter(({ id }) => id !== me.userId || selected.has(id))
    .toSorted((a, b) => a.displayName.localeCompare(b.displayName));

  const options = (values: readonly string[] = [], humansOnly = false) => {
    const offered = (
      humansOnly ? available.filter(({ kind }) => kind === "human") : available
    ).map((person) => optionFor(person));

    const ids = new Set(["me", "none", ...offered.map(({ value }) => value)]);

    for (const value of values) {
      if (ids.has(value)) continue;

      const person = next.get(value);
      offered.push(
        person
          ? optionFor(person)
          : { value, label: `Selected person (${value})` },
      );
    }

    return offered;
  };

  return { assignees: options(assignee), owners: options(owner, true) };
}
