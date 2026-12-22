/** Query keys for initiatives. */
export const initiativeKeys = {
  all: ["initiatives"] as const,
  list: ["initiatives", "list"] as const,
  includingArchived: ["initiatives", "including-archived"] as const,
  detail: (id: string) => ["initiatives", "detail", id] as const,
  dailyUpdates: (initiativeId: string) =>
    ["initiatives", initiativeId, "daily-updates"] as const,
};
