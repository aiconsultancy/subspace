/** Query keys for the administration pages. */
export const adminKeys = {
  all: ["admin"] as const,
  rosters: ["admin", "roster"] as const,
  projectRoster: (id: string) => ["admin", "project-roster", id] as const,
  roster: (initiativeId: string) => ["admin", "roster", initiativeId] as const,
  memberChange: ["admin", "member-change"] as const,
  projectMemberChange: ["admin", "project-member-change"] as const,
};
