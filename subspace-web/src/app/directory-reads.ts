import { identityKeys } from "@/integrations/identity/keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";

import type { QueryClient } from "@tanstack/react-query";

/** Reads again who the person is, and which projects and initiatives there are. */
export function refreshDirectories(client: QueryClient) {
  for (const queryKey of [
    identityKeys.all,
    initiativeKeys.all,
    projectReads.directory,
  ])
    refreshReads(client, { queryKey });
}
