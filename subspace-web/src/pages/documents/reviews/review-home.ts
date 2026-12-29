import type { DocumentHome } from "@/integrations/documents/types.ts";

/** Renaming the home keeps the review audience. Moving the document changes it. */
export function reviewHomeKey(home: DocumentHome) {
  return home && `${home.kind}:${home.id}`;
}
