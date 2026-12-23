import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

import { initiativeDailyUpdatesKey } from "@/integrations/initiatives/page-keys.ts";
import { useDailyUpdates } from "@/integrations/initiatives/queries.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { isApiError } from "@/lib/api/errors.ts";

/**
 * The daily updates an initiative page shows: every page read so far, a
 * way to read the next one that then focuses the first update it added,
 * and whether the section is hidden because the person may not read them.
 * An access change reads them again from the start.
 */
export function useDailyUpdatesSection(initiativeId: string) {
  const queryClient = useQueryClient();
  const query = useDailyUpdates(initiativeId);
  const summaries = useRef<(HTMLElement | null)[]>([]);
  const focusFrom = useRef<number | null>(null);

  const updates = query.data?.pages.flatMap((page) => page.items) ?? [];
  const count = updates.length;

  useOnAccessChange(() => {
    void queryClient.resetQueries({
      queryKey: initiativeDailyUpdatesKey(initiativeId),
    });
  });

  useEffect(() => {
    const first = focusFrom.current;

    if (first === null || count <= first) return;

    focusFrom.current = null;
    summaries.current[first]?.focus();
  }, [count]);

  const hidden =
    isApiError(query.error, "forbidden") ||
    isApiError(query.error, "notFound") ||
    isApiError(query.error, "accessRequired");

  const showOlder = async () => {
    if (query.isFetchingNextPage) return;

    focusFrom.current = count;

    const result = await query.fetchNextPage();

    if (result.isFetchNextPageError) focusFrom.current = null;
  };

  return {
    query,
    updates,
    hidden,
    showOlder,
    summaryRef: (index: number) => (element: HTMLElement | null) => {
      summaries.current[index] = element;
    },
  };
}
