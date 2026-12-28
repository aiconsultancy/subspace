import { Skeleton } from "@/components/patterns/Skeleton.tsx";

import type { FleetComms } from "./fleet-comms.ts";

export interface CommsGapProps {
  readonly fleetName: string;
  /** Null for a fleet that no browser can reach. */
  readonly comms: FleetComms | null;
}

/** Why a fleet's messages may be missing from Comms; `ConnectionNotice` says when it is offline. */
export function CommsGap({ fleetName, comms }: CommsGapProps) {
  switch (comms) {
    case "loading": {
      return (
        <Skeleton variant="rows" label={`Loading messages from ${fleetName}`} />
      );
    }

    case "missing": {
      return (
        <p className="py-3 wrap-anywhere text-muted-foreground">
          {`Some channels of ${fleetName} did not load, so messages for you may be missing.`}
        </p>
      );
    }

    case null: {
      return (
        <p className="py-3 wrap-anywhere text-muted-foreground">
          {`${fleetName} has no web chat address. Its messages for you show in the desktop app only.`}
        </p>
      );
    }

    case "offline":
    case "ready": {
      return null;
    }
  }
}
