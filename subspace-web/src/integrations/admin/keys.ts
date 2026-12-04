/** Query keys for the administration pages. */
export const adminKeys = {
  all: ["admin"] as const,
  rosters: ["admin", "roster"] as const,
  roster: (initiativeId: string) => ["admin", "roster", initiativeId] as const,
};
