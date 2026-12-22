import { projectKeys } from "@/integrations/projects/keys.ts";

/** All issue documents and private drafts, including drafts of project documents. */
export const documentReads = ["document"] as const;

/** Used by the route title loader before the document page code loads. */
export function projectDocumentKey(projectKey: string, documentId: string) {
  return [...projectKeys.project(projectKey), "document", documentId] as const;
}
