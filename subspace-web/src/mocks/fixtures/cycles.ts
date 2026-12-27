/** The Customer portal's two-week cycles, by number. The others have none. */
import { webId } from "./web/ids.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

type Cycle = components["schemas"]["CycleSummary"];

export const cyclesByProject: Readonly<Record<string, readonly Cycle[]>> = {
  WEB: [
    { id: webId("cycle", 1), number: 1, state: "closed" },
    { id: webId("cycle", 2), number: 2, state: "current" },
    { id: webId("cycle", 3), number: 3, state: "upcoming" },
  ],
};
