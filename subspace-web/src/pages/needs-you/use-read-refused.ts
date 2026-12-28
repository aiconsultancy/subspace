import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { inboxReadDenied } from "@/integrations/notifications/queries.ts";

import type { QueryKey, UseQueryResult } from "@tanstack/react-query";

interface Read extends Pick<UseQueryResult, "error" | "isPending"> {
  readonly queryKey: QueryKey;
}

/**
 * Which of these reads are closed to the person, by the names given here.
 * Reading one again clears its query's error, so a refusal stands until the
 * next answer.
 */
export function useRefusedReads(reads: ReadonlyMap<string, Read>) {
  const { queryClient } = useServices();
  const [last, setLast] = useState<readonly string[]>([]);

  const refused = Array.from(reads)
    .filter(([name, { error, isPending, queryKey }]) =>
      isPending
        ? last.includes(name) ||
          inboxReadDenied(queryClient.getQueryState(queryKey)?.error)
        : inboxReadDenied(error),
    )
    .map(([name]) => name);

  if (refused.join(" ") !== last.join(" ")) setLast(refused);

  return refused;
}

/** Whether what this query reads is closed to the person. */
export function useReadRefused(
  queryKey: QueryKey,
  { error, isPending }: Omit<Read, "queryKey">,
) {
  const reads = new Map([["read", { error, isPending, queryKey }]]);

  return useRefusedReads(reads).length > 0;
}
