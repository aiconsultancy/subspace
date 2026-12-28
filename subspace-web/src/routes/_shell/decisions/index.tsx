import { createFileRoute } from "@tanstack/react-router";

import { titleHead } from "@/lib/page-title.ts";
import { readBoolean, readString } from "@/lib/search-params.ts";
import { DecisionsPage } from "@/pages/decisions/DecisionsPage.tsx";
import { allStatuses, isAssigneeId } from "@/pages/decisions/address-values.ts";

import type { DecisionsSearch } from "@/pages/decisions/filters.ts";

// Shared links without an explicit status include every decision.
function assignment(search: Record<string, unknown>) {
  const status = readString(search["status"]);
  const alias = readString(search["assignee"])?.toLowerCase();

  if (
    search["assignedToMe"] !== undefined ||
    search["assigneeId"] !== undefined ||
    !alias
  )
    return {
      status,
      assignedToMe: readBoolean(search["assignedToMe"]),
      assigneeId: readString(search["assigneeId"]),
    };

  const sharedStatus = status ?? allStatuses;

  if (alias === "me") return { status: sharedStatus, assignedToMe: true };

  if (alias === "all") return { status: sharedStatus };

  if (isAssigneeId(alias)) return { status: sharedStatus, assigneeId: alias };

  return { status };
}

export const Route = createFileRoute("/_shell/decisions/")({
  head: () => titleHead("Decisions"),
  validateSearch: (search: Record<string, unknown>): DecisionsSearch => {
    const filters = {
      // Discard the raw alias before the router validates the merged search again.
      assignee: undefined,
      ...assignment(search),
      project: readString(search["project"]),
      maker: readString(search["maker"]),
      q: readString(search["q"]),
    };

    return filters;
  },
  component: DecisionsPage,
});
