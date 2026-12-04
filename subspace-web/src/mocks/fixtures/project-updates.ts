/** Project updates, newest first: Platform API has two; the others none. */
import { personOf } from "./project-pages.ts";
import { people } from "./people.ts";
import { projects } from "./projects.ts";

import type { ProjectUpdate } from "@/integrations/project-updates/types.ts";

const platform = projects.find((project) => project.key === "PLAT");

export const updatesByProject: Readonly<
  Record<string, readonly ProjectUpdate[]>
> = {
  PLAT: [
    {
      id: "00000000-0000-4000-8000-000000000801",
      projectId: platform?.id ?? "",
      body: "Sessions now survive a restart. **PLAT-12** is in review, and M2 is on course for 10 December.",
      contentIncluded: true,
      health: "onTrack",
      previousHealth: "atRisk",
      author: personOf(people.ada),
      version: 1,
      createdAt: "2026-12-02T16:30:00Z",
      updatedAt: "2026-12-02T16:30:00Z",
      editedAt: null,
      mentions: [],
    },
    {
      id: "00000000-0000-4000-8000-000000000802",
      projectId: platform?.id ?? "",
      body: "The session store needs a decision before M2.",
      contentIncluded: true,
      health: "atRisk",
      previousHealth: null,
      author: personOf(people.ada),
      version: 1,
      createdAt: "2026-11-25T16:30:00Z",
      updatedAt: "2026-11-25T16:30:00Z",
      editedAt: null,
      mentions: [],
    },
  ],
};
