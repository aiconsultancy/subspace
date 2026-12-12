import { projectKeys } from "@/integrations/projects/keys.ts";

export const projectEvidenceKeys = {
  support: ["project-evidence", "supported"] as const,
  project: (key: string) => [...projectKeys.project(key), "evidence"] as const,
};
