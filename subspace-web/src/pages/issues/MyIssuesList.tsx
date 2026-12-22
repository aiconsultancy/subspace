import { Skeleton } from "@/components/patterns/Skeleton.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";
import { ProjectSelectionProblem } from "@/pages/projects/ProjectSelectionProblem.tsx";

import { IssueListSection } from "./components/list/IssueListSection.tsx";
import { myIssuesTabs } from "./my-issues-tabs.ts";
import { isFiltered } from "./query.ts";

import type { IssueListSectionProps } from "./components/list/IssueListSection.tsx";
import type { MyIssuesTab } from "./my-issues-tabs.ts";
import type { MyIssues } from "./use-my-issues.ts";

interface MyIssuesListProps extends Pick<
  IssueListSectionProps,
  "controls" | "search"
> {
  readonly page: MyIssues;
  readonly onSelectTab: (tab: MyIssuesTab) => void;
  readonly onSelectProject: (key: string) => void;
}

export function MyIssuesList({
  page,
  controls,
  search,
  onSelectTab,
  onSelectProject,
}: MyIssuesListProps) {
  const { selection } = page;
  const current = myIssuesTabs.find((item) => item.id === page.tab);

  const problem =
    selection.status === "all" ||
    selection.status === "selected" ? undefined : (
      <ProjectSelectionProblem
        selection={selection}
        loading={
          <Skeleton variant="rows" count={6} label="Loading your issues" />
        }
        onRetry={page.handleRetry}
      />
    );

  return (
    <IssueListSection
      controls={controls}
      list={page.list}
      tabs={
        <ToggleTabs
          label="Which issues"
          items={myIssuesTabs.map((item, index) => ({
            id: item.id,
            label: item.label,
            count: page.counts[index] ?? null,
          }))}
          current={page.tab}
          onSelect={onSelectTab}
        />
      }
      before={
        "projects" in selection ? (
          <ProjectSelect
            selection={selection}
            allowAll
            onSelect={onSelectProject}
          />
        ) : null
      }
      search={search}
      searchPlaceholder="Search issues"
      fields={page.fields}
      filters={page.applied}
      onChange={page.handleFiltersChange}
      filtered={isFiltered(page.applied)}
      peopleProjects={page.peopleProjects}
      instead={problem}
      what="list"
      loadingLabel="Loading your issues"
      skeletonRows={6}
      emptyText={current?.empty ?? myIssuesTabs[0]?.empty ?? ""}
      onRetry={page.handleRetry}
    />
  );
}
