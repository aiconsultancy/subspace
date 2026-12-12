import { ProblemState } from "@/components/patterns/ProblemState.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";
import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { Button } from "@/components/ui/button.tsx";
import { toApiError, unlessGone } from "@/lib/api/errors.ts";
import { missingProjectError } from "@/integrations/projects/selection.ts";
import { ProjectSelectionProblem } from "@/pages/projects/ProjectSelectionProblem.tsx";

import { ProjectEvidenceResults } from "./ProjectEvidenceResults.tsx";

import type { useProjectEvidencePage } from "./use-project-evidence-page.ts";

type Page = ReturnType<typeof useProjectEvidencePage>;

const loadingEvidence = (
  <Skeleton variant="rows" count={6} label="Loading project evidence" />
);

export function ProjectEvidenceContent({ page }: { readonly page: Page }) {
  const { directory, list, filters, handleFiltersChange } = page;
  const { selection } = directory;

  if (selection.status !== "selected")
    return (
      <ProjectSelectionProblem
        selection={selection}
        loading={loadingEvidence}
        directoryLabel="project directory"
        onRetry={() => {
          void directory.refetch();
        }}
      />
    );

  const results = unlessGone(list.data, list.error);

  if (results === undefined) {
    if (list.error === null || list.isFetching) return loadingEvidence;

    const error = toApiError(list.error);

    if (error.kind === "notFound" || error.kind === "forbidden")
      return <ProblemState error={missingProjectError} what="project" />;

    return (
      <ProblemState
        error={error}
        what="project evidence"
        onRetry={() => {
          void list.restart();
        }}
      />
    );
  }

  return (
    <>
      <RefreshNotice failed={list.isRefetchError || directory.refreshFailed} />
      {list.isRefetchError ? (
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          disabled={list.isFetching}
          onClick={() => {
            void list.restart();
          }}
        >
          Retry
        </Button>
      ) : null}
      <ProjectEvidenceResults
        project={selection.project.key}
        filters={filters}
        results={results}
        list={list}
        onClear={() => {
          handleFiltersChange({ state: "all", addedBy: "anyone", q: "" });
        }}
      />
    </>
  );
}
