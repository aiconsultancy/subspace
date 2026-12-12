import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { apiErrorFor, toApiError, unlessGone } from "@/lib/api/errors.ts";
import { NoProjects } from "@/pages/issues/components/list/NoProjects.tsx";

import { ProjectEvidenceResults } from "./ProjectEvidenceResults.tsx";

import type { useProjectEvidencePage } from "./use-project-evidence-page.ts";

type Page = ReturnType<typeof useProjectEvidencePage>;

const loadingEvidence = (
  <Skeleton variant="rows" count={6} label="Loading project evidence" />
);

export function ProjectEvidenceContent({ page }: { readonly page: Page }) {
  const { directory, key, projectKey, list, filters, handleFiltersChange } =
    page;

  if (directory.data === undefined) {
    if (directory.error === null) return loadingEvidence;

    return (
      <ProblemState
        error={toApiError(directory.error)}
        what="project directory"
        onRetry={() => {
          void directory.refetch();
        }}
      />
    );
  }

  if (key === null) return <NoProjects />;

  if (projectKey === null)
    return <ProblemState error={apiErrorFor(404, null)} what="project" />;

  const first = unlessGone(list.data, list.error)?.pages[0];

  if (first === undefined) {
    if (list.error === null || list.isFetching) return loadingEvidence;

    const error = toApiError(list.error);

    return (
      <ProblemState
        error={error}
        what={error.kind === "notFound" ? "project" : "project evidence"}
        onRetry={() => {
          void list.refetch();
        }}
      />
    );
  }

  return (
    <>
      <RefreshNotice failed={list.isRefetchError || directory.isRefetchError} />
      <ProjectEvidenceResults
        project={projectKey}
        filters={filters}
        first={first}
        list={list}
        onClear={() => {
          handleFiltersChange({ state: "all", addedBy: "anyone", q: "" });
        }}
      />
    </>
  );
}
