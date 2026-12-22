import { getRouteApi } from "@tanstack/react-router";
import { useEffect } from "react";

import { useUrlSearchDraft } from "@/components/patterns/use-search-draft.ts";
import {
  catalogueReadDenied,
  useDocumentCatalogue,
} from "@/integrations/documents/catalogue.ts";
import { useProjectSelection } from "@/integrations/projects/selection.ts";

import type { CatalogueTab } from "@/integrations/documents/catalogue.ts";

const route = getRouteApi("/_shell/documents/");

export function useCataloguePage() {
  const params = route.useSearch();
  const navigate = route.useNavigate();
  const directory = useProjectSelection(params.project);
  const { selection } = directory;
  const project = selection.status === "selected" ? selection.project : null;
  const projectKey = project?.key ?? null;
  const tab: CatalogueTab = params.tab ?? "project";

  const list = useDocumentCatalogue(projectKey, {
    tab,
    cursor: params.cursor,
    q: params.q,
  });

  // Preserve the resolved project when this view becomes a Back destination.
  useEffect(() => {
    if (params.project === undefined && projectKey !== null)
      void navigate({
        replace: true,
        search: (previous) => ({
          ...previous,
          project: projectKey,
        }),
      });
  }, [navigate, params.project, projectKey]);

  const search = useUrlSearchDraft(params.q ?? "", (q) => {
    void navigate({
      replace: true,
      search: (previous) => ({
        ...previous,
        q: q || undefined,
        cursor: undefined,
      }),
    });
  });

  const denied = catalogueReadDenied(list.error);

  return {
    directory,
    project,
    tab,
    search,
    list,
    denied,
    data: denied ? undefined : list.data,
    query: params.q,
    cursor: params.cursor,
    paged: params.cursor !== undefined,
    handleProjectChange: (key: string) => {
      void navigate({
        search: (previous) => ({
          ...previous,
          project: key,
          cursor: undefined,
        }),
      });
    },
    handleTabChange: (next: CatalogueTab) => {
      void navigate({
        search: (previous) => ({
          ...previous,
          tab: next === "issue" ? next : undefined,
          cursor: undefined,
        }),
      });
    },
    goToPage: (cursor?: string) => {
      void navigate({ search: (previous) => ({ ...previous, cursor }) });
    },
  };
}
