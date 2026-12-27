import type { LiveStatus } from "@/lib/live/live-updates.ts";

/** What the account menu says for each live status. */
export const liveLabels: Readonly<Record<LiveStatus, string>> = {
  off: "Live updates off",
  idle: "Live updates ready",
  connecting: "Connecting to live updates",
  live: "Live updates on",
  reconnecting: "Reconnecting live updates",
  unavailable: "Live updates paused",
};
