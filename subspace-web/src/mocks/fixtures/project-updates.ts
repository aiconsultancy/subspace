/** Project updates by project, newest first. The archived importer has none. */
import { people, personOf } from "./people.ts";
import { projects } from "./projects.ts";
import { webUpdates } from "./web/updates.ts";

import type { ProjectUpdate } from "@/integrations/project-updates/types.ts";
import type { PersonKey } from "./issues.ts";

export interface ProjectUpdateSeed {
  readonly id: string;
  readonly author: PersonKey;
  readonly at: string;
  readonly health: ProjectUpdate["health"];
  readonly previousHealth?: ProjectUpdate["health"];
  readonly body: string;
}

function updates(
  projectKey: string,
  seeds: readonly ProjectUpdateSeed[],
): ProjectUpdate[] {
  const project = projects.find(({ key }) => key === projectKey);

  return seeds.map(({ id, author, at, health, previousHealth, body }) => ({
    id,
    projectId: project?.id ?? "",
    body,
    contentIncluded: true,
    health,
    previousHealth: previousHealth ?? null,
    author: personOf(people[author]),
    version: 1,
    createdAt: at,
    updatedAt: at,
    editedAt: null,
    mentions: [],
  }));
}

export const updatesByProject: Readonly<
  Record<string, readonly ProjectUpdate[]>
> = {
  PLAT: updates("PLAT", [
    {
      id: "00000000-0000-4000-8000-000000000801",
      author: "ada",
      at: "2026-12-02T16:30:00Z",
      health: "onTrack",
      previousHealth: "atRisk",
      body: "Sessions now survive a restart on both test servers. The last revision of the design waits for one approval (D-00041-PLAT), and M2 is on course for 10 December.",
    },
    {
      id: "00000000-0000-4000-8000-000000000802",
      author: "ada",
      at: "2026-11-25T16:30:00Z",
      health: "atRisk",
      body: "The session store needs a decision before M2.",
    },
  ]),
  MOB: updates("MOB", [
    {
      id: "00000000-0000-4000-8000-000000000803",
      author: "rui",
      at: "2026-12-01T15:00:00Z",
      health: "atRisk",
      previousHealth: "onTrack",
      body: "Reading offline works on every test phone (MOB-2). Writing offline is behind: **MOB-3** loses the order of comments when the signal drops twice, so MOB-4 starts a week later than planned.\n\nThe field trial still starts on 15 January if both are done before the holidays.",
    },
    {
      id: "00000000-0000-4000-8000-000000000804",
      author: "rui",
      at: "2026-11-20T15:30:00Z",
      health: "onTrack",
      body: "People can read their lists without a signal, and sign in with a passkey (MOB-12). Next is writing offline.",
    },
  ]),
  WEB: updates("WEB", webUpdates),
};
