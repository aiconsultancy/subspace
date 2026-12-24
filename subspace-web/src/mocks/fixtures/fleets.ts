import { people } from "./people.ts";

import type { FleetAccess, FleetGrant } from "@/integrations/fleets/types.ts";

export const exampleFleet = {
  id: "00000000-0000-4000-8000-000000000040",
  name: "Example fleet",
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
  id: "00000000-0000-4000-8000-000000000044",
  name: "Training fleet",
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
