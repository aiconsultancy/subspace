import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { inboxReadDenied } from "@/integrations/notifications/queries.ts";

import type { QueryKey, UseQueryResult } from "@tanstack/react-query";

/**
 * Whether what this query reads is closed to the person. Reading it again
 * clears the query's error, so a refusal stands until the next answer.
 */
export function useReadRefused(
  queryKey: QueryKey,
  { error, isPending }: Pick<UseQueryResult, "error" | "isPending">,
) {
  const { queryClient } = useServices();

  const [last, setLast] = useState(() =>
    inboxReadDenied(queryClient.getQueryState(queryKey)?.error),
  );

  const refused = isPending ? last : inboxReadDenied(error);

  if (refused !== last) setLast(refused);

  return refused;
}
