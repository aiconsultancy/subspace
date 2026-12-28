/**
 * Tab titles from the query cache, for the route loaders. They never fetch:
 * the pages load the data, and `useTabTitle` reloads the route once it is
 * there.
 */
import {
  documentPlaceKey,
  projectDocumentKey,
} from "@/integrations/documents/read-keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { projectReads } from "@/integrations/projects/read-keys.ts";
import { unlessGone } from "@/lib/api/errors.ts";

import type { QueryClient } from "@tanstack/react-query";
import type {
  DocumentPlace,
  ProjectDocument,
} from "@/integrations/documents/types.ts";
import type { InitiativeDetail } from "@/integrations/initiatives/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** The initiative's name, or "Projects". */
export function projectsTitle(
  queryClient: QueryClient,
  initiativeId: string | undefined,
) {
  if (initiativeId === undefined) return "Projects";

  const detail = queryClient.getQueryState<InitiativeDetail>(
    initiativeKeys.detail(initiativeId),
  );

  return detail?.status === "error"
    ? "Projects"
    : (detail?.data?.name ?? "Projects");
}

/** The project's name, or its key in capitals. */
export function projectTitle(queryClient: QueryClient, projectKey: string) {
  const project = queryClient.getQueryData<Project>(
    projectReads.detail(projectKey),
  );

  return project?.name ?? projectKey.trim().toUpperCase();
}

/** The project document's title, or "Document": also once it is gone. */
export function projectDocumentTitle(
  queryClient: QueryClient,
  projectKey: string,
  documentId: string,
) {
  const state = queryClient.getQueryState<ProjectDocument>(
    projectDocumentKey(projectKey.trim(), documentId),
  );

  return unlessGone(state?.data, state?.error)?.title ?? "Document";
}

/** What the tab calls a document opened by its ID: an issue's goes by its key. */
export function placeTitle(place: DocumentPlace | undefined) {
  if (place === undefined) return "Document";

  return place.kind === "issue"
    ? place.document.reference
    : place.document.title;
}

/** `placeTitle` of the document with this ID, gone after a 403 or 404. */
export function documentTitle(queryClient: QueryClient, documentId: string) {
  const state = queryClient.getQueryState<DocumentPlace>(
    documentPlaceKey(documentId),
  );

  return placeTitle(unlessGone(state?.data, state?.error));
}
