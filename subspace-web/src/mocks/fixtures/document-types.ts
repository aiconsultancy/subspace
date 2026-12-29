import type { DocumentType } from "@/integrations/projects/types.ts";

/** The organisation's own document types, by what they are for. */
export const customTypeIds = {
  architecture: "00000000-0000-4000-8000-000000000951",
  runbook: "00000000-0000-4000-8000-000000000952",
  handover: "00000000-0000-4000-8000-000000000953",
  releasePlan: "00000000-0000-4000-8000-000000000954",
} as const;

export const documentTypes: readonly DocumentType[] = [
  {
    id: customTypeIds.architecture,
    name: "Architecture",
    isActive: true,
    version: 1,
  },
  {
    id: customTypeIds.runbook,
    name: "Runbook",
    isActive: true,
    version: 1,
  },
  {
    id: customTypeIds.handover,
    name: "Handover",
    isActive: false,
    version: 2,
  },
  {
    id: customTypeIds.releasePlan,
    name: "Release plan",
    isActive: true,
    version: 1,
  },
];
