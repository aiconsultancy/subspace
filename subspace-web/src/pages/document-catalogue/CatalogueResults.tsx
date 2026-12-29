import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { toApiError } from "@/lib/api/errors.ts";

import { CatalogueFiles } from "./CatalogueFiles.tsx";
import { CatalogueList } from "./CatalogueList.tsx";
import { CataloguePager } from "./CataloguePager.tsx";
import { OtherDocuments } from "./OtherDocuments.tsx";

import type { Project } from "@/integrations/projects/types.ts";
import type { CataloguePage } from "./use-catalogue-page.ts";

interface CatalogueResultsProps {
  readonly page: CataloguePage;
  readonly project: Project;
}

/** What the Documents page shows for the chosen project and view. */
export function CatalogueResults({ page, project }: CatalogueResultsProps) {
  const { data, list } = page;

  const refresh = () => {
    void list.refetch();
  };

  const search = {
    catalogueProject: project.key,
    catalogueInProject: page.inProject || undefined,
    catalogueQ: page.query,
    catalogueCursor: page.cursor,
  };

  return (
    <>
      <RefreshNotice failed={data !== undefined && list.isRefetchError} />
      {data === undefined && list.isError ? (
        <ProblemState
          error={toApiError(list.error)}
          what="documents"
          onRetry={refresh}
        />
      ) : null}
      {data === undefined && !list.isError ? (
        <Skeleton variant="block" height={180} label="Loading documents" />
      ) : null}
      {data === undefined ? null : (
        <CatalogueList
          data={data}
          project={project}
          search={search}
          onRefresh={refresh}
        />
      )}
      <CataloguePager page={page} />
      {data?.kind === "tree" ? (
        <OtherDocuments project={project} pages={data.items} search={search} />
      ) : null}
      {page.tab === "project" && !page.denied ? (
        <CatalogueFiles project={project} />
      ) : null}
    </>
  );
}
