import { hashKey } from "@tanstack/react-query";

import { adminKeys } from "@/integrations/admin/keys.ts";
import { fleetDirectoryReads } from "@/integrations/fleets/read-keys.ts";
import { identityKeys } from "@/integrations/identity/keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { initiativeArchiveKey } from "@/integrations/initiatives/page-keys.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";
import { peopleKeys } from "@/integrations/people/keys.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";

import type { Query, QueryClient } from "@tanstack/react-query";

const initiativeList = hashKey(initiativeArchiveKey);

/**
 * Whether a read can have another answer now. A file never does. The reply to
 * `/me` also fills the list of all initiatives, unless an older read of that
 * list is under way: then the list is read again too.
 */
const canChange = ({ options, queryHash, state }: Query) =>
  !("staleTime" in options && options.staleTime === Infinity) &&
  (queryHash !== initiativeList || state.fetchStatus !== "idle");

/** Reads again all that is shown, and marks the rest stale. */
export function refreshAll(client: QueryClient) {
  refreshReads(client, { predicate: canChange });
}

/** The same for who the person is, and which projects, initiatives, fleets and people there are. */
export function refreshDirectories(client: QueryClient) {
  for (const queryKey of [
    identityKeys.all,
    initiativeKeys.all,
    projectReads.directory,
    fleetDirectoryReads,
    peopleKeys.all,
    adminKeys.all,
  ])
    refreshReads(client, { queryKey, predicate: canChange });

  // A project's own page learns from its detail that it is archived.
  refreshReads(client, {
    queryKey: projectReads.perProject,
    predicate: ({ queryKey }) => queryKey[3] === "detail",
  });
}
