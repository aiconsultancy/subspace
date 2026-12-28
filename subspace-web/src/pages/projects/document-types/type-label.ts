import type { DocumentType } from "@/integrations/projects/types.ts";

/** "Runbook", or "Handover (retired)" once new documents can't have it. */
export function typeLabel({
  name,
  isActive,
}: Pick<DocumentType, "name" | "isActive">) {
  return isActive ? name : `${name} (retired)`;
}
