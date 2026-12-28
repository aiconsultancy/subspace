import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import {
  useLiveRefresh,
  useOnDocumentChange,
} from "@/integrations/live/hooks.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  fetchDocuments,
  fetchLinkedDocumentPage,
  fetchProjectIssueDocumentPage,
} from "./api.ts";
import { documentKeys } from "./keys.ts";
import { treeRefreshMs } from "./tree.ts";

import type { QueryKey } from "@tanstack/react-query";
import type { Project } from "@/integrations/projects/types.ts";

export type CatalogueTab = "project" | "issue";

interface CatalogueFilters {
  readonly tab: CatalogueTab;
  readonly q?: string | undefined;
  readonly cursor?: string | undefined;
}

export function catalogueReadDenied(error: unknown) {
  return (
    isApiError(error) &&
    (error.kind === "forbidden" ||
      error.kind === "notFound" ||
      error.kind === "accessRequired" ||
      error.kind === "unauthorised")
  );
}

/**
 * One accessible project and what the active tab shows of it: without a
 * search every page of its tree, read at once; otherwise one server-paged
 * result, the project documents that match a search or its issue documents.
 * Archived pages come with the tree. They keep their place in it and count
 * towards its levels.
 */
export function useDocumentCatalogue(
  project: Pick<Project, "id" | "key"> | null,
  { tab, q, cursor }: CatalogueFilters,
) {
  const { api, queryClient } = useServices();
  const { id, key } = project ?? { id: "", key: "" };
  const catalogueKey = documentKeys.catalogue(key);

  const refresh = (...queryKeys: readonly QueryKey[]) => {
    for (const queryKey of queryKeys)
      void queryClient.invalidateQueries({ queryKey });
  };

  // The whole tree is not read again for each change to an issue.
  useLiveRefresh(project === null ? [] : [key], () => {
    refresh([...catalogueKey, "issue"], projectKeys.attachments(key));
  });

  useOnDocumentChange(() => {
    refresh([...catalogueKey, "project"], documentKeys.projectList(key));
  });

  return useQuery({
    queryKey: [...catalogueKey, tab, q, cursor],
    enabled: project !== null,
    refetchInterval: tab === "project" && treeRefreshMs,
    queryFn: async ({ client, queryKey, signal }) => {
      const query = {
        limit: "20",
        ...(q !== undefined && { q }),
        ...(cursor !== undefined && { cursor }),
      };

      try {
        if (tab === "issue")
          return {
            kind: "issue",
            ...(await fetchProjectIssueDocumentPage(api, key, query, signal)),
          } as const;

        if (q !== undefined)
          return {
            kind: "matches",
            ...(await fetchLinkedDocumentPage(
              api,
              { targetKind: "project", targetId: key },
              query,
              signal,
            )),
          } as const;

        return {
          kind: "tree",
          ...(await fetchDocuments(
            api,
            { homeKind: "project", homeId: id, includeArchived: "true" },
            signal,
          )),
        } as const;
      } catch (error) {
        if (!signal.aborted && catalogueReadDenied(error)) {
          // Keep the denied query mounted to publish its error, but discard its
          // old rows and cached pages that could reappear through Back.
          client.getQueryCache().find({ queryKey })?.setState({
            data: undefined,
            dataUpdatedAt: 0,
          });
          client.removeQueries({
            queryKey: catalogueKey,
            predicate: (cached) => cached.queryKey !== queryKey,
          });
          void client.resetQueries({ queryKey: projectKeys.attachments(key) });
        }

        throw error;
      }
    },
  });
}
