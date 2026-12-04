/** Query keys for project updates; under the project's key, so a project refresh covers them. */
export const projectUpdateKeys = {
  latest: (projectKey: string) =>
    ["project", projectKey.toUpperCase(), "updates", "latest"] as const,
};
