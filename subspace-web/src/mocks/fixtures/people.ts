/**
 * Sample people and agents. Every address uses the reserved fixture domain,
 * so `check-dist` can prove none of this reaches a production build.
 */
import { fixtureEmailDomain } from "@/mocks/markers.ts";

import type { InitiativeRole } from "@/integrations/identity/types.ts";
import type { Persona } from "@/mocks/state.ts";

export interface FixturePerson {
  readonly id: string;
  readonly displayName: string;
  readonly username: string | null;
  readonly email: string | null;
  readonly kind: "human" | "agent";
  readonly isAdmin: boolean;
  /** Initiative id → role, in scoped access mode. */
  readonly roles: Readonly<Record<string, InitiativeRole>>;
  readonly lastActiveAt: string | null;
}

export const initiativeIds = {
  platform: "00000000-0000-4000-8000-000000000101",
  mobile: "00000000-0000-4000-8000-000000000102",
} as const;

function email(local: string) {
  return `${local}@${fixtureEmailDomain}`;
}

function human(
  id: string,
  displayName: string,
  local: string,
  roles: FixturePerson["roles"],
  isAdmin = false,
): FixturePerson {
  return {
    id,
    displayName,
    username: email(local),
    email: email(local),
    kind: "human",
    isAdmin,
    roles,
    lastActiveAt: "2026-12-02T09:14:00Z",
  };
}

function agent(id: string, displayName: string): FixturePerson {
  return {
    id,
    displayName,
    username: displayName.toLocaleLowerCase("en-GB"),
    email: null,
    kind: "agent",
    isAdmin: false,
    roles: {
      [initiativeIds.platform]: "contributor",
      [initiativeIds.mobile]: "contributor",
    },
    lastActiveAt: "2026-12-02T08:40:00Z",
  };
}

export const people = {
  ada: human(
    "00000000-0000-4000-8000-000000000001",
    "Ada Kim",
    "ada.kim",
    {
      [initiativeIds.platform]: "owner",
      [initiativeIds.mobile]: "contributor",
    },
    true,
  ),
  rui: human("00000000-0000-4000-8000-000000000002", "Rui Barros", "rui", {
    [initiativeIds.platform]: "contributor",
    [initiativeIds.mobile]: "contributor",
  }),
  noor: human(
    "00000000-0000-4000-8000-000000000003",
    "Noor Haddad",
    "noor.haddad",
    { [initiativeIds.platform]: "viewer" },
  ),
  tom: human(
    "00000000-0000-4000-8000-000000000004",
    "Tom Okafor",
    "tom.okafor",
    {},
  ),
  mei: human("00000000-0000-4000-8000-000000000005", "Mei Lin", "mei.lin", {}),
  orion: agent("00000000-0000-4000-8000-000000000011", "Orion"),
  lyra: agent("00000000-0000-4000-8000-000000000012", "Lyra"),
} as const;

export const everyone: readonly FixturePerson[] = Object.values(people);

/** The person each persona signs in as. */
export const personaPeople: Readonly<Record<Persona, FixturePerson>> = {
  admin: people.ada,
  contributor: people.rui,
  viewer: people.noor,
  waiting: people.tom,
};

/** How the mock tools name each persona. */
export const personaLabels: Readonly<Record<Persona, string>> = {
  admin: `${people.ada.displayName}, administrator`,
  contributor: `${people.rui.displayName}, contributor`,
  viewer: `${people.noor.displayName}, viewer`,
  waiting: `${people.tom.displayName}, awaiting access`,
};
