/** Query keys for milestones; under the project's key, so a project refresh covers them. */
export const milestoneKeys = {
  list: (projectKey: string) =>
    ["project", projectKey.toUpperCase(), "milestones"] as const,
};
