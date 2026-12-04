/** Query keys for initiatives. */
export const initiativeKeys = {
  all: ["initiatives"] as const,
  list: ["initiatives", "list"] as const,
  dailyUpdates: (initiativeId: string) =>
    ["initiatives", initiativeId, "daily-updates"] as const,
};
