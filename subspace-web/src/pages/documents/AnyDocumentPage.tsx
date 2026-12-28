import { getRouteApi } from "@tanstack/react-router";

import { useDocumentPlace } from "@/integrations/documents/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { isDocumentId } from "@/lib/document-search.ts";

import { DocumentPage } from "./DocumentPage.tsx";
import { SharedDocument } from "./SharedDocument.tsx";

const route = getRouteApi("/_shell/documents/$reference");

/**
 * `/documents/<reference>`: an issue document by its key, or a document of
 * any kind by its ID.
 */
export function AnyDocumentPage() {
  const reference = route.useParams().reference.trim();
  const search = route.useSearch();
  const byId = isDocumentId(reference);
  const query = useDocumentPlace(reference, byId);
  const place = unlessGone(query.data, query.error);

  if (!byId || place?.kind === "issue") return <DocumentPage />;

  return <SharedDocument place={place} query={query} search={search} />;
}
