import { useIdentity } from "@/integrations/identity/queries.ts";
import { useProjectPeople } from "@/integrations/people/queries.ts";

import type { Option } from "./FilterSelect.tsx";

/**
 * The people the Owner filter offers by name, while `enabled`: everyone
 * who reaches the list's projects, by name, leaving out the viewer, whom
 * "Owned by me" already offers.
 */
export function useOwnerFilterOptions(
  projectKeys: readonly string[],
  enabled: boolean,
): readonly Option[] {
  const { me } = useIdentity();
  const people = useProjectPeople(projectKeys, enabled);

  return people
    .filter((person) => person.id !== me.userId)
    .map((person) => ({ value: person.id, label: person.displayName }))
    .toSorted((a, b) => a.label.localeCompare(b.label));
}
