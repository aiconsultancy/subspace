import { Link, linkOptions } from "@tanstack/react-router";

import { EmptyState } from "@/components/patterns/EmptyState.tsx";
import { FoldingGroup } from "@/components/patterns/FoldingGroup.tsx";
import { ShowMore } from "@/components/patterns/ShowMore.tsx";
import { Button } from "@/components/ui/button.tsx";

import { ProjectEvidenceIssue } from "./ProjectEvidenceIssue.tsx";

import type { useProjectEvidence } from "@/integrations/project-evidence/queries.ts";
import type { ProjectEvidenceResult } from "@/integrations/project-evidence/results.ts";
import type { ProjectEvidenceFilters } from "@/integrations/project-evidence/types.ts";

import type { IssueReturnSearch } from "@/pages/issues/issue-search.ts";

interface ProjectEvidenceResultsProps {
  readonly project: string;
  readonly inProject: boolean;
  readonly filters: ProjectEvidenceFilters;
  readonly issueReturn: IssueReturnSearch;
  readonly results: ProjectEvidenceResult;
  readonly list: ReturnType<typeof useProjectEvidence>;
  readonly onClear: () => void;
}

/** The matching counts, ordered groups and the cursor pager. */
export function ProjectEvidenceResults({
  project,
  inProject,
  filters,
  issueReturn,
  results,
  list,
  onClear,
}: ProjectEvidenceResultsProps) {
  const { issuesWithEvidence, entries, completedWithoutEvidence } =
    results.summary;

  const missing = { view: "done", type: "issue", hasEvidence: false } as const;

  const issues = inProject
    ? linkOptions({
        to: "/projects/$projectKey/issues",
        params: { projectKey: project },
        search: missing,
      })
    : linkOptions({ to: "/issues", search: { project, ...missing } });

  function evidenceRows() {
    if (results.rows.length === 0) {
      const filtered =
        filters.state !== "all" ||
        filters.addedBy !== "anyone" ||
        filters.q !== "";

      return (
        <EmptyState
          framed
          icon="projectEvidence"
          heading={filtered ? "No evidence matches" : "No evidence yet"}
          actions={
            filtered ? (
              <Button size="sm" variant="outline" onClick={onClear}>
                Clear filters
              </Button>
            ) : undefined
          }
        >
          {filtered
            ? "Try another search, or clear the filters."
            : "Evidence added to issues in this project appears here."}
        </EmptyState>
      );
    }

    if (filters.groupBy === "none")
      return (
        <section
          aria-label="Issues with evidence"
          className="divide-y divide-line rounded-lg border border-line"
        >
          {results.rows.map((row) => (
            <ProjectEvidenceIssue key={row.id} row={row} search={issueReturn} />
          ))}
        </section>
      );

    const ungrouped =
      filters.groupBy === "tracker" ? "No tracker" : "No milestone";

    return results.groups.map(({ group, rows }) => (
      <FoldingGroup
        key={group.key}
        action={
          group.tracker ? (
            <Link
              to="/issues/$issueKey"
              params={{ issueKey: group.tracker.identifier }}
              hash="issue-evidence"
              search={issueReturn}
              aria-label={`Tracker evidence for ${group.tracker.identifier}`}
              className="mx-4 my-1 rounded-sm font-medium underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
            >
              Tracker evidence
            </Link>
          ) : null
        }
        label={
          <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 wrap-anywhere">
            {group.tracker ? (
              <span className="font-mono text-xs font-normal text-muted-foreground">
                {group.tracker.identifier} · Tracker
              </span>
            ) : null}
            <span>
              {group.tracker?.title ?? group.milestone?.name ?? ungrouped}
            </span>
            <span className="font-normal text-muted-foreground tabular-nums">
              {group.issuesWithEvidence} of {group.issuesTotal}{" "}
              {group.issuesTotal === 1
                ? "issue has evidence"
                : "issues have evidence"}
            </span>
          </span>
        }
      >
        <div className="divide-y divide-line">
          {rows.map((row) => (
            <ProjectEvidenceIssue key={row.id} row={row} search={issueReturn} />
          ))}
        </div>
      </FoldingGroup>
    ));
  }

  return (
    <>
      <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-[13px] text-muted-foreground">
        <output aria-label="Evidence totals">
          <strong className="font-semibold text-strong">
            {issuesWithEvidence} {issuesWithEvidence === 1 ? "issue" : "issues"}{" "}
            with evidence
          </strong>
          {" · "}
          {entries} {entries === 1 ? "item" : "items"}
        </output>
        {completedWithoutEvidence > 0 ? (
          <Link
            to={issues.to}
            params={"params" in issues ? issues.params : {}}
            search={issues.search}
            className="rounded-sm underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
          >
            {completedWithoutEvidence === 1
              ? "1 completed issue has no evidence"
              : `${completedWithoutEvidence} completed issues have no evidence`}
          </Link>
        ) : null}
      </div>
      {evidenceRows()}
      <ShowMore
        hasMore={list.hasNextPage}
        loading={list.isFetching}
        problem={
          list.isFetchNextPageError && !list.restartRequired
            ? "More evidence did not load. Try again."
            : null
        }
        onMore={list.handleMore}
      />
      {list.restartRequired ? (
        <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
          <p role="alert" className="text-[13px] text-danger">
            This evidence page could not be opened.
          </p>
          <Button
            size="sm"
            variant="outline"
            disabled={list.isFetching}
            onClick={list.handleRestart}
          >
            Restart from page one
          </Button>
        </div>
      ) : null}
    </>
  );
}
