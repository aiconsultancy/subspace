/** Query keys for channel statuses and their history. */
export const channelKeys = {
  all: ["channels"] as const,
  allStatuses: ["channels", "statuses"] as const,
  counts: ["channels", "statuses", "counts"] as const,
  statuses: (fleetId: string) => ["channels", "statuses", fleetId] as const,
  history: (fleetId: string, shipId: string | null) =>
    ["channels", "history", fleetId, shipId] as const,
};
