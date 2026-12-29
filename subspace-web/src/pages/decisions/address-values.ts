import { readBoolean, readString } from "@/lib/search-params.ts";
import type { DecisionsSearch } from "./filters.ts";

/**
 * What the decisions route checks in its address. Apart from `filters.ts`, as
 * routes are in the first file that every page loads.
 */

/** The `status` value for every status. */
export const allStatuses = "all";

export function isAssigneeId(value: string) {
  return /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value);
}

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

export function readDecisionsSearch(
  search: Record<string, unknown>,
): DecisionsSearch {
  const filters = {
    // Discard the raw alias before the router validates the merged search again.
    assignee: undefined,
    ...assignment(search),
    project: readString(search["project"]),
    maker: readString(search["maker"]),
    q: readString(search["q"]),
  };

  return filters;
}
