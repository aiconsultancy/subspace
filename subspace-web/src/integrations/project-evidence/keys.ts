import { projectKeys } from "@/integrations/projects/keys.ts";

export const projectEvidenceKeys = {
  project: (key: string) => [...projectKeys.project(key), "evidence"] as const,
};
