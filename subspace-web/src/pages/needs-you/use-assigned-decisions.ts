import { useState } from "react";

import { useServices } from "@/app/services-context.ts";
import { decisionKeys } from "@/integrations/decisions/keys.ts";
import { useDecisionList } from "@/integrations/decisions/queries.ts";
import {
  affectsDecisions,
  useActivityRefresh,
  useWatchAllProjects,
} from "@/integrations/live/activity.ts";
import { useOnAccessChange } from "@/integrations/live/hooks.ts";
import { readFilters } from "@/pages/decisions/filters.ts";

/** The same read as `/decisions?assignedToMe=true`. */
const filters = readFilters({ assignedToMe: true });

/** When each of these IDs was last found missing from a list it had been in. */
function useLeftAt(ids: readonly string[], readAt: number) {
  const [last, setLast] = useState({
    ids,
    readAt,
    leftAt: new Map<string, number>(),
  });

  if (readAt === last.readAt) return last.leftAt;

  const left = last.ids.filter((id) => !ids.includes(id));

  const leftAt = new Map([
    ...last.leftAt,
    ...left.map((id) => [id, readAt] as const),
  ]);

  setLast({ ids, readAt, leftAt });

  return leftAt;
}

/** The open decisions assigned to the person, kept current by live updates. */
export function useAssignedDecisions() {
  const { queryClient } = useServices();
  const list = useDecisionList(filters);
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];

  const leftAt = useLeftAt(
    items.map(({ id }) => id),
    list.dataUpdatedAt,
  );

  useWatchAllProjects();
  useActivityRefresh(decisionKeys.lists, affectsDecisions);

  // As on the Decisions page: what was shown may be out of reach now.
  useOnAccessChange(() => {
    void queryClient.resetQueries({ queryKey: decisionKeys.lists });
  });

  return { list, items, leftAt };
}
