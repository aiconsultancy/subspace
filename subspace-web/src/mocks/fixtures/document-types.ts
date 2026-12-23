import type { DocumentType } from "@/integrations/projects/types.ts";

export const documentTypes: readonly DocumentType[] = [
  {
    id: "00000000-0000-4000-8000-000000000951",
    name: "Architecture",
    isActive: true,
    version: 1,
  },
  {
    id: "00000000-0000-4000-8000-000000000952",
    name: "Runbook",
    isActive: true,
    version: 1,
  },
  {
    id: "00000000-0000-4000-8000-000000000953",
    name: "Handover",
    isActive: false,
    version: 2,
  },
];
