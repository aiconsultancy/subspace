import { useQuery } from "@tanstack/react-query";

import { useServices } from "@/app/services-context.ts";
import { useLiveRefresh } from "@/integrations/live/hooks.ts";
import { projectKeys } from "@/integrations/projects/keys.ts";
import { isApiError } from "@/lib/api/errors.ts";

import {
  fetchLinkedDocumentPage,
  fetchProjectIssueDocumentPage,
} from "./api.ts";
import { documentKeys } from "./keys.ts";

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

/** One accessible project and one server-paged result for the active tab. */
export function useDocumentCatalogue(
  projectKey: string | null,
  { tab, q, cursor }: CatalogueFilters,
) {
  const { api, queryClient } = useServices();
  const key = projectKey ?? "";
  const catalogueKey = documentKeys.catalogue(key);

  useLiveRefresh(projectKey === null ? [] : [projectKey], () => {
    void queryClient.invalidateQueries({ queryKey: catalogueKey });
    void queryClient.invalidateQueries({
      queryKey: projectKeys.attachments(key),
    });
  });

  return useQuery({
    queryKey: [...catalogueKey, tab, q, cursor],
    enabled: projectKey !== null,
    queryFn: async ({ client, queryKey, signal }) => {
      const query = {
        limit: "20",
        ...(q !== undefined && { q }),
        ...(cursor !== undefined && { cursor }),
      };

      try {
        if (tab === "issue")
          return {
            tab,
            ...(await fetchProjectIssueDocumentPage(api, key, query, signal)),
          } as const;

        return {
          tab,
          ...(await fetchLinkedDocumentPage(
            api,
            { targetKind: "project", targetId: key },
            query,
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
          client.removeQueries({ queryKey: catalogueKey, type: "inactive" });
          void client.resetQueries({ queryKey: projectKeys.attachments(key) });
        }

        throw error;
      }
    },
  });
}
