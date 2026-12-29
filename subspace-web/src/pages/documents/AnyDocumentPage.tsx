import { getRouteApi } from "@tanstack/react-router";

import { useDocumentPlace } from "@/integrations/documents/queries.ts";
import { unlessGone } from "@/lib/api/errors.ts";
import { isDocumentId } from "@/lib/document-search.ts";
import { placeTitle } from "@/pages/projects/tab-titles.ts";
import { useTabTitle } from "@/pages/projects/use-tab-title.ts";

import { ReviewScope } from "./reviews/ReviewScope.tsx";
import { DocumentPage } from "./DocumentPage.tsx";
import { SharedDocument } from "./SharedDocument.tsx";
import { useKeptRecord } from "./use-kept-record.ts";

const routeId = "/_shell/documents/$reference";
const route = getRouteApi(routeId);

/**
 * `/documents/<reference>`: an issue document by its key, or a document of
 * any kind by its ID.
 */
export function AnyDocumentPage() {
  const reference = route.useParams().reference.trim();
  const search = route.useSearch();
  const { title } = route.useLoaderData();
  const byId = isDocumentId(reference);
  const query = useDocumentPlace(reference, byId);
  const place = unlessGone(query.data, query.error);
  const kept = useKeptRecord(reference, place, query.error);

  useTabTitle(routeId, title, byId ? placeTitle(place) : title);

  // An issue's document reads itself, also while its place is read again.
  if (!byId || kept?.kind === "issue" || place?.kind === "issue")
    return <DocumentPage />;

  return (
    <ReviewScope key={reference} available={place !== undefined}>
      <SharedDocument place={place} query={query} search={search} />
    </ReviewScope>
  );
}
