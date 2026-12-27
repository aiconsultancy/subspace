import { projectReads } from "@/integrations/projects/read-keys.ts";

/** All issue documents and private drafts, including drafts of project documents. */
export const documentReads = ["document"] as const;

/** Where to read the document with this ID; route title loaders use it too. */
export function documentPlaceKey(id: string) {
  return [...documentReads, id.toUpperCase(), "place"] as const;
}

/** Used by the route title loader before the document page code loads. */
export function projectDocumentKey(projectKey: string, documentId: string) {
  return [...projectReads.project(projectKey), "document", documentId] as const;
}
