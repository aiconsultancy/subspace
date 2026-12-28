/** Query keys for the administration pages. */
export const adminKeys = {
  all: ["admin"] as const,
  rosters: ["admin", "roster"] as const,
  projectRoster: (id: string) => ["admin", "project-roster", id] as const,
  roster: (initiativeId: string) => ["admin", "roster", initiativeId] as const,
  /** The version that a write of ours made of this one. */
  rosterVersionAfter: (initiativeId: string, version: number) =>
    ["admin", "roster-version-after", initiativeId, version] as const,
};
