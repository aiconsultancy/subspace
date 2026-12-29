import { useOpenDecisions } from "@/integrations/decisions/queries.ts";
import { useProjectDocuments } from "@/integrations/documents/queries.ts";
import { useTrackers } from "@/integrations/issues/queries.ts";

/** The reads behind an overview's panels of open decisions, trackers and documents. */
export function useProjectWork(projectKey: string) {
  return {
    decisions: useOpenDecisions(projectKey),
    trackers: useTrackers(projectKey, true),
    documents: useProjectDocuments(projectKey),
  };
}
