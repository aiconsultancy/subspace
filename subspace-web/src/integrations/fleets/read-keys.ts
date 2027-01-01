/** Which fleets there are, and who has access to each. */
export const fleetDirectoryReads = ["fleets", "directory"] as const;

/** Crew reads that must be reset when access changes. */
export const crewReads = ["fleets", "crew"] as const;
