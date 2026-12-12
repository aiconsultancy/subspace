import { useState } from "react";

import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectPeople } from "@/integrations/people/queries.ts";

import type { Option } from "./FilterSelect.tsx";

/** Owner filter values that are not a person. */
const notPeople = new Set(["", "me", "none"]);

/**
 * The people the Owner filter offers by name, while `enabled`: everyone
 * who reaches the list's projects, by name, leaving out the viewer, whom
 * "Owned by me" already offers.
 *
 * The person `selected` stays offered when the list's projects change and
 * they are not among the new people, so the select shows the filter that
 * still applies: by the name they were last offered under, or as
 * "Selected person".
 */
export function useOwnerFilterOptions(
  projectKeys: readonly string[],
  enabled: boolean,
  selected: string,
): readonly Option[] {
  const { me } = useIdentity();
  const people = useProjectPeople(projectKeys, enabled);
  const [remembered, setRemembered] = useState<Option | null>(null);

  const options = people
    .filter((person) => person.id !== me.userId)
    .map((person) => ({ value: person.id, label: person.displayName }))
    .toSorted((a, b) => a.label.localeCompare(b.label));

  if (notPeople.has(selected)) return options;

  const offered = options.find((option) => option.value === selected);

  if (offered !== undefined) {
    // Kept from this render to the next, for when the people change.
    if (
      remembered?.value !== offered.value ||
      remembered.label !== offered.label
    )
      setRemembered(offered);

    return options;
  }

  return [
    ...options,
    {
      value: selected,
      label:
        remembered?.value === selected ? remembered.label : "Selected person",
    },
  ];
}
