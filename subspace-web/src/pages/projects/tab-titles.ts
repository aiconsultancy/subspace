/**
 * Tab titles from the query cache, for the route loaders. They never fetch:
 * the pages load the data, and `useTabTitle` reloads the route once it is
 * there.
 */
import { documentKeys } from "@/integrations/documents/keys.ts";
import { initiativeKeys } from "@/integrations/initiatives/keys.ts";
import { projectPageKeys } from "@/integrations/projects/project-keys.ts";

import type { QueryClient } from "@tanstack/react-query";
import type { ProjectDocument } from "@/integrations/documents/types.ts";
import type { Initiative } from "@/integrations/initiatives/types.ts";
import type { Project } from "@/integrations/projects/types.ts";

/** The initiative's name, or "Projects". */
export function projectsTitle(
  queryClient: QueryClient,
  initiativeId: string | undefined,
) {
  if (initiativeId === undefined) return "Projects";

  const initiatives = queryClient.getQueryData<readonly Initiative[]>(
    initiativeKeys.list,
  );

  return (
    initiatives?.find((initiative) => initiative.id === initiativeId)?.name ??
    "Projects"
  );
}

/** The project's name, or its key in capitals. */
export function projectTitle(queryClient: QueryClient, projectKey: string) {
  const project = queryClient.getQueryData<Project>(
    projectPageKeys.detail(projectKey),
  );

  return project?.name ?? projectKey.trim().toUpperCase();
}

/** The project document's title, or "Document". */
export function projectDocumentTitle(
  queryClient: QueryClient,
  projectKey: string,
  documentId: string,
) {
  const document = queryClient.getQueryData<ProjectDocument>(
    documentKeys.projectDocument(projectKey.trim(), documentId),
  );

  return document?.title ?? "Document";
}
