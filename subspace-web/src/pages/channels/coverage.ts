import type { ChannelStatus } from "@/integrations/channels/types.ts";

/** How far a status can be relied on, by the rules of Subspace Desktop. */
export type Coverage =
  | "current"
  | "empty"
  | "pending"
  | "stale"
  | "unconfirmed"
  | "unverified";

/** `read` is false when the last refresh failed and the status is an earlier one. */
export function coverageOf(status: ChannelStatus, read: boolean): Coverage {
  const { confirmed, current, enabled, freshness } = status;

  if (read && freshness === "empty") return "empty";

  if (!read || !enabled || current?.phase === "unavailable")
    return "unverified";

  if (freshness !== "current" && freshness !== "pending") return freshness;

  if (current === null) return "empty";

  if (freshness === "pending") return "pending";

  return confirmed && !current.generated && current.author.trim() !== ""
    ? "current"
    : "unconfirmed";
}

/**
 * The line above a status. Only a current, confirmed status with no
 * requests may say that nothing is needed.
 */
export function attentionLabel(coverage: Coverage, requests: number) {
  switch (coverage) {
    case "current": {
      return requests === 0 ? "Nothing needed from you" : null;
    }

    case "empty": {
      return "Waiting for the first briefing";
    }

    case "stale": {
      return "Status overdue";
    }

    case "unverified": {
      return "Status unverified";
    }

    case "pending":
    case "unconfirmed": {
      return null;
    }
  }
}
