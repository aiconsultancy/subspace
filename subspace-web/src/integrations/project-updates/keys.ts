import { projectKeys } from "@/integrations/projects/keys.ts";

/** Query keys for project updates; under the project's key, so a project refresh covers them. */
export const projectUpdateKeys = {
  latest: (projectKey: string) =>
    [...projectKeys.project(projectKey), "updates", "latest"] as const,
};
