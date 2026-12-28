import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";

import { useServices } from "@/app/services-context.ts";
import { useUrlSearchDraft } from "@/components/patterns/use-search-draft.ts";
import {
  catalogueReadDenied,
  useDocumentCatalogue,
} from "@/integrations/documents/catalogue.ts";
import { useProjectSelection } from "@/integrations/projects/selection.ts";

import type { CatalogueTab } from "@/integrations/documents/catalogue.ts";

const route = getRouteApi("/_shell/documents/");

export type CataloguePage = ReturnType<typeof useCataloguePage>;

export function useCataloguePage() {
  const { catalogueTrail } = useServices();
  const params = route.useSearch();
  const navigate = route.useNavigate();
  const directory = useProjectSelection(params.project);
  const { selection } = directory;
  const project = selection.status === "selected" ? selection.project : null;
  const projectKey = project?.key ?? null;
  const tab: CatalogueTab = params.tab ?? "project";

  // The tree is read whole. An old address can still have a page of its list.
  const cursor =
    tab === "project" && params.q === undefined ? undefined : params.cursor;

  const pageKey = (at: string) =>
    JSON.stringify([projectKey, tab, params.q, at]);

  const previousCursor = useSyncExternalStore(catalogueTrail.subscribe, () =>
    cursor ? catalogueTrail.previous(pageKey(cursor)) : undefined,
  );

  const list = useDocumentCatalogue(project, { tab, cursor, q: params.q });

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
  const data = denied ? undefined : list.data;

  const nextCursor =
    data === undefined || data.kind === "tree" ? null : data.nextCursor;

  return {
    directory,
    project,
    tab,
    search,
    list,
    denied,
    data,
    query: params.q,
    cursor,
    paged: cursor !== undefined,
    previousCursor,
    nextCursor,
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
      // Drop the shared scope alias so it cannot override the new tab.
      void navigate({
        search: {
          project: projectKey ?? undefined,
          q: params.q,
          tab: next === "issue" ? next : undefined,
          cursor: undefined,
        },
      });
    },
    goToPage: (to?: string) => {
      if (to && to === nextCursor)
        catalogueTrail.remember(pageKey(to), cursor ?? null);

      void navigate({ search: (previous) => ({ ...previous, cursor: to }) });
    },
  };
}
