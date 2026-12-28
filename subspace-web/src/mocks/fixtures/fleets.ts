import { people } from "./people.ts";

import type {
  Fleet,
  FleetAccess,
  FleetGrant,
} from "@/integrations/fleets/types.ts";

/** Fixture IDs: ships 70xxx, officers 71xxx. */
export const ships = {
  beacon: "00000000-0000-4000-8000-000000070001",
  harbour: "00000000-0000-4000-8000-000000070002",
  compass: "00000000-0000-4000-8000-000000070003",
  anvil: "00000000-0000-4000-8000-000000070004",
  skiff: "00000000-0000-4000-8000-000000070005",
} as const;

type Officer = Pick<Fleet["agents"][number], "name" | "userId">;

/** Where a fleet's IRC server is, which its record says in two shapes. */
export const ircFields = (irc: Fleet["irc"]) => ({
  ircHost: irc.host,
  ircPort: irc.port,
  ircTls: irc.tls,
  ircWebsocketUrl: irc.websocketUrl,
  irc,
});

/** A fleet as the directory lists it: its rear admiral, and a captain for each ship. */
function directoryEntry(
  id: string,
  name: string,
  slug: string,
  rearAdmiral: Officer,
  captains: readonly (Officer & {
    readonly shipId: string;
    readonly ship: string;
  })[],
): Fleet {
  const nick = (officer: string) => `${slug}-${officer.toLowerCase()}`;

  return {
    id,
    slug,
    name,
    ...ircFields({
      host: `${slug}.chat.example.test`,
      port: 6697,
      tls: true,
      websocketUrl: `wss://${slug}.chat.example.test/irc`,
    }),
    vmHost: null,
    starbaseChannel: `#${slug}-starbase`,
    commandChannel: `#${slug}-command`,
    fleetApiUrl: null,
    agentsViewUrl: null,
    rearAdmiralName: rearAdmiral.name,
    captainNames: captains.map((captain) => captain.name),
    createdAt: "2026-10-01T09:00:00Z",
    updatedAt: "2026-11-20T09:00:00Z",
    version: 1,
    agents: [
      {
        ...rearAdmiral,
        rank: "rearAdmiral",
        shipId: null,
        ship: null,
        ircNick: nick(rearAdmiral.name),
        shipChannel: null,
        available: true,
      },
      ...captains.map(({ shipId, ship, ...captain }) => ({
        ...captain,
        rank: "captain" as const,
        shipId,
        ship,
        ircNick: nick(captain.name),
        shipChannel: `#${nick(ship)}`,
        available: true,
      })),
    ],
    ships: captains.map(({ shipId, ship }) => ({
      id: shipId,
      name: ship,
      channel: `#${nick(ship)}`,
    })),
  };
}

export const exampleFleet = {
  ...directoryEntry(
    "00000000-0000-4000-8000-000000000040",
    "Example fleet",
    "example",
    { userId: people.rowan.id, name: people.rowan.displayName },
    [
      {
        userId: "00000000-0000-4000-8000-000000071002",
        name: "Moss",
        shipId: ships.anvil,
        ship: "Anvil",
      },
      {
        userId: people.perseus.id,
        name: people.perseus.displayName,
        shipId: ships.beacon,
        ship: "Beacon",
      },
      {
        userId: "00000000-0000-4000-8000-000000071003",
        name: "Juno",
        shipId: ships.compass,
        ship: "Compass",
      },
      {
        userId: "00000000-0000-4000-8000-000000071004",
        name: "Sable",
        shipId: ships.harbour,
        ship: "Harbour",
      },
    ],
  ),
  services: {
    stargate: "https://stargate.example.test",
    agentsview: "https://agentsview.example.test",
    officerCode: true,
    pairing: true,
    providers: false,
  } satisfies FleetAccess["services"],
  grants: [
    {
      subject: "all",
      role: "observer",
      officerCode: false,
      pairing: false,
      providers: false,
    },
    {
      subject: people.rui.id,
      role: "fleetAdmin",
      officerCode: true,
      pairing: true,
      providers: false,
    },
  ] satisfies FleetGrant[],
};

export const trainingFleet = {
  ...directoryEntry(
    "00000000-0000-4000-8000-000000000044",
    "Training fleet",
    "training",
    { userId: "00000000-0000-4000-8000-000000071005", name: "Hazel" },
    [
      {
        userId: "00000000-0000-4000-8000-000000071006",
        name: "Finch",
        shipId: ships.skiff,
        ship: "Skiff",
      },
    ],
  ),
  services: {
    stargate: null,
    agentsview: null,
    officerCode: false,
    pairing: false,
    providers: false,
  } satisfies FleetAccess["services"],
  grants: [],
};

export const fleets = [exampleFleet, trainingFleet];

/** Takes the fleets off their IRC servers, for where nothing plays those. */
export function removeIrcServers() {
  const nowhere = { host: null, port: null, tls: null, websocketUrl: null };

  for (const fleet of fleets) Object.assign(fleet, ircFields(nowhere));
}

/** The fleets as the API lists them, without what only the mock keeps. */
export function listedFleets(): readonly Fleet[] {
  return fleets.map(
    ({ services: _services, grants: _grants, ...fleet }) => fleet,
  );
}
