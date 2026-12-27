/** Sample initiatives: fictional, neutral names. */
import { exampleFleet, trainingFleet } from "./fleets.ts";
import { initiativeIds } from "./people.ts";

export interface FixtureInitiative {
  readonly id: string;
  readonly name: string;
  readonly channels: string;
  /** The fleets that work on it. */
  readonly fleetIds: readonly string[];
}

export const initiatives: readonly FixtureInitiative[] = [
  {
    id: initiativeIds.platform,
    name: "Platform launch",
    channels: "#platform-launch",
    fleetIds: [exampleFleet.id],
  },
  {
    id: initiativeIds.mobile,
    name: "Mobile client",
    channels: "#mobile-client",
    fleetIds: [trainingFleet.id],
  },
];
