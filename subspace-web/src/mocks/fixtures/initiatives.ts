/** Sample initiatives: fictional, neutral names. */
import { initiativeIds } from "./people.ts";

export interface FixtureInitiative {
  readonly id: string;
  readonly name: string;
  readonly channels: string;
}

export const initiatives: readonly FixtureInitiative[] = [
  {
    id: initiativeIds.platform,
    name: "Platform launch",
    channels: "#platform-launch",
  },
  {
    id: initiativeIds.mobile,
    name: "Mobile client",
    channels: "#mobile-client",
  },
];
