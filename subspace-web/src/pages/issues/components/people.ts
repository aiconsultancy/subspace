import type { ChipPerson } from "@/components/patterns/PersonChip.tsx";
import type { Person } from "@/integrations/issues/types.ts";

/** A person as avatars and chips show them. */
export function chipPerson(
  person: Person | null | undefined,
): ChipPerson | null {
  if (!person) return null;

  return {
    name: person.displayName,
    kind: person.kind,
    former: person.isFormerMember,
  };
}
