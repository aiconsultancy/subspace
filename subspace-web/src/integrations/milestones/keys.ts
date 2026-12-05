import { projectKeys } from "@/integrations/projects/keys.ts";

/** Query keys for milestones; under the project's key, so a project refresh covers them. */
export const milestoneKeys = {
  list: (projectKey: string) =>
    [...projectKeys.project(projectKey), "milestones"] as const,
};
