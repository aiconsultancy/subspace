import type { Channel } from "./channels.ts";

export type ChannelTab = "history" | "messages" | "status";

export const tabLabels: Readonly<Record<ChannelTab, string>> = {
  status: "Status",
  messages: "Messages",
  history: "Status history",
};

const commandTabs = ["messages"] as const;
const officerTabs = ["status", "messages", "history"] as const;

/** A channel's tabs, and the one open: `wanted`, or its first. */
export function readTabs(channel: Channel, wanted: string | undefined) {
  // No officer writes a status for a command channel.
  const tabs = channel.kind === "command" ? commandTabs : officerTabs;

  return { tabs, tab: tabs.find((id) => id === wanted) ?? tabs[0] };
}
