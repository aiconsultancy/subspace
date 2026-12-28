/**
 * Sample people and agents. Every address uses the reserved fixture domain,
 * so `check-dist` can prove none of this reaches a production build.
 */
import { fixtureEmailDomain } from "@/mocks/markers.ts";

import type { InitiativeRole } from "@/integrations/identity/types.ts";
import type { components } from "@/lib/api/generated/schema.d.ts";
import type { Persona } from "@/mocks/state.ts";

type Person = components["schemas"]["Person"];

export interface FixturePerson {
  readonly id: string;
  readonly displayName: string;
  readonly username: string | null;
  readonly email: string | null;
  readonly kind: "human" | "agent";
  readonly isAdmin: boolean;
  /** Initiative id → role, in scoped access mode. */
  readonly roles: Readonly<Record<string, InitiativeRole>>;
  readonly contributingProjectKeys?: readonly string[];
  readonly projectMembershipRoles?: boolean;
  readonly lastActiveAt: string | null;
}

export const organisationId = "00000000-0000-4000-8000-0000000000aa";

export const initiativeIds = {
  platform: "00000000-0000-4000-8000-000000000101",
  mobile: "00000000-0000-4000-8000-000000000102",
  /** Under Platform launch, with no projects yet. */
  payments: "00000000-0000-4000-8000-000000000103",
  /** Top level, with no members. */
  research: "00000000-0000-4000-8000-000000000104",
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
      [initiativeIds.research]: "owner",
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
    {
      [initiativeIds.platform]: "viewer",
      [initiativeIds.payments]: "contributor",
    },
  ),
  tom: human(
    "00000000-0000-4000-8000-000000000004",
    "Tom Okafor",
    "tom.okafor",
    {},
  ),
  mei: human("00000000-0000-4000-8000-000000000005", "Mei Lin", "mei.lin", {}),
  perseus: agent("00000000-0000-4000-8000-000000000011", "Perseus"),
  lynx: agent("00000000-0000-4000-8000-000000000012", "Lynx"),
  /** The Example fleet's rear admiral, who files what Stargate finds. */
  rowan: agent("00000000-0000-4000-8000-000000071001", "Rowan"),
  /** Captain of Anvil, which builds and releases. */
  moss: agent("00000000-0000-4000-8000-000000071002", "Moss"),
  /** Captain of Harbour, which looks after the API's limits. */
  sable: agent("00000000-0000-4000-8000-000000071004", "Sable"),
  /** Captain of Skiff in the Training fleet, on the mobile app. */
  finch: agent("00000000-0000-4000-8000-000000071006", "Finch"),
  /** Owns Payments and Mobile client; seen mostly on the administration pages. */
  jonas: {
    ...human(
      "00000000-0000-4000-8000-000000000006",
      "Jonas Weber",
      "jonas.weber",
      {
        [initiativeIds.platform]: "viewer",
        [initiativeIds.payments]: "owner",
        [initiativeIds.mobile]: "owner",
      },
    ),
    lastActiveAt: "2026-11-28T15:30:00Z",
  },
  /** Has never signed in with a username. */
  ines: {
    ...human(
      "00000000-0000-4000-8000-000000000007",
      "Ines Duarte",
      "ines.duarte",
      {
        [initiativeIds.mobile]: "viewer",
      },
    ),
    username: null,
    lastActiveAt: null,
  },
  /** Design lead: answers for the Customer portal's designs and releases. */
  jane: human(
    "00000000-0000-4000-8000-000000000008",
    "Jane Adeyemi",
    "jane.adeyemi",
    { [initiativeIds.platform]: "contributor" },
  ),
  /** Product owner of the Customer portal. */
  joe: human(
    "00000000-0000-4000-8000-000000000009",
    "Joe Santos",
    "joe.santos",
    { [initiativeIds.platform]: "contributor" },
  ),
} as const satisfies Readonly<Record<string, FixturePerson>>;

export const everyone: readonly FixturePerson[] = Object.values(people);

const projectContributor = { ...people.tom, projectMembershipRoles: true };

/** The person each persona signs in as. */
export const personaPeople: Readonly<Record<Persona, FixturePerson>> = {
  admin: people.ada,
  "project-admin": { ...people.ada, projectMembershipRoles: true },
  contributor: people.rui,
  viewer: people.noor,
  waiting: people.tom,
  owner: people.jonas,
  "one-project": { ...projectContributor, contributingProjectKeys: ["PLAT"] },
  "many-projects": {
    ...projectContributor,
    contributingProjectKeys: ["PLAT", "MOB", "LEG"],
  },
};

/** How the mock tools name each persona. */
export const personaLabels: Readonly<Record<Persona, string>> = {
  admin: `${people.ada.displayName}, administrator`,
  "project-admin": `${people.ada.displayName}, project access administrator`,
  contributor: `${people.rui.displayName}, contributor`,
  viewer: `${people.noor.displayName}, viewer`,
  waiting: `${people.tom.displayName}, awaiting access`,
  owner: `${people.jonas.displayName}, initiative owner`,
  "one-project": `${people.tom.displayName}, one project`,
  "many-projects": `${people.tom.displayName}, several projects`,
};

type Posting = Pick<NonNullable<Person["agent"]>, "rank" | "fleet">;

const example = (rank: Posting["rank"]): Posting => ({
  rank,
  fleet: "Example fleet",
});

/** The agents' ranks, and their fleets. */
const postings: Readonly<Record<string, Posting>> = {
  [people.rowan.id]: example("rearAdmiral"),
  [people.perseus.id]: example("captain"),
  [people.moss.id]: example("captain"),
  [people.sable.id]: example("captain"),
  [people.finch.id]: { rank: "captain", fleet: "Training fleet" },
};

/** A fixture person as the API's `Person`, the shape issues, documents and milestones embed. */
export function personOf(person: FixturePerson): Person {
  return {
    userId: person.id,
    displayName: person.displayName,
    username: person.username,
    isFormerMember: false,
    kind: person.kind,
    agent:
      person.kind === "agent"
        ? {
            ...(postings[person.id] ?? example("crew")),
            ship: null,
            fleetId: null,
            shipId: null,
          }
        : null,
  };
}
