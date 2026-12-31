import { documentKeys } from "@/integrations/documents/keys.ts";
import { refreshReads } from "@/integrations/live/refresh.ts";

import { issueKeys } from "./keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { fetchDesigns } from "./api.ts";

/** Refresh cached histories before the issue's design list changes. A
 * snapshot is immutable and the gallery reads each new one by number. */
export function refreshDesignHistory(client: QueryClient, issueId: string) {
  const designs = client.getQueryData<Awaited<ReturnType<typeof fetchDesigns>>>(
    issueKeys.designs(issueId),
  );

  for (const design of designs?.items ?? [])
    if (design.issueId === issueId && design.type === "design")
      refreshReads(client, { queryKey: documentKeys.revisions(design.id) });
}
