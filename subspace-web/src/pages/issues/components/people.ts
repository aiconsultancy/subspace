import type { ChipPerson } from "@/components/patterns/PersonChip.tsx";
import type { Person } from "@/integrations/issues/types.ts";

const rankLabels = {
  rearAdmiral: "Rear admiral",
  captain: "Captain",
  crew: "Crew",
} as const;

/** Older issue responses can identify an agent without giving its rank. */
export function agentRank(person: Person) {
  return person.kind === "agent" && person.agent?.rank
    ? rankLabels[person.agent.rank]
    : undefined;
}

/** A person as avatars and chips show them. */
export function chipPerson(person: Person): ChipPerson;
export function chipPerson(
  person: Person | null | undefined,
): ChipPerson | null;
export function chipPerson(
  person: Person | null | undefined,
): ChipPerson | null {
  if (!person) return null;

  return {
    name: person.displayName,
    kind: person.kind,
    agentRank: agentRank(person),
    former: person.isFormerMember,
  };
}
