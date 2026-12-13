import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { myIssuesTabs } from "./my-issues-tabs.ts";

import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { IssueListSection } from "./components/list/IssueListSection.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { isFiltered } from "./query.ts";
import { useIssueSearch, useListControls } from "./use-list-controls.ts";
import { useMyIssues } from "./use-my-issues.ts";

const route = getRouteApi("/_shell/issues/mine");

/** My issues: what the person is assigned, owns or follows, in every project. */
export function MyIssuesPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const controls = useListControls();
  const page = useMyIssues(search.tab, controls);
  const searchDraft = useIssueSearch(page.applied.q, page.handleFiltersChange);
  const current = myIssuesTabs.find((item) => item.id === page.tab);

  return (
    <>
      <PageHeader
        title="My issues"
        description="Issues you are assigned, own or follow, across your initiatives."
        actions={
          <NewIssueAction
            canCreate={page.canCreate}
            open={controls.creating !== null}
            onOpenChange={controls.handleCreatingChange}
            projects={page.editable}
            projectKey={null}
          />
        }
      />
      <div className="flex flex-col gap-4">
        {page.readOnlyNames === null ? null : (
          <ReadOnlyNote names={page.readOnlyNames} />
        )}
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
              onSelect={(tab) => {
                void navigate({ search: (previous) => ({ ...previous, tab }) });
              }}
            />
          }
          search={searchDraft}
          searchPlaceholder="Search issues"
          fields={page.fields}
          filters={page.applied}
          onChange={page.handleFiltersChange}
          filtered={isFiltered(page.applied)}
          ownerProjects={page.ownerProjects}
          what="list"
          loadingLabel="Loading your issues"
          skeletonRows={6}
          emptyText={current?.empty ?? myIssuesTabs[0]?.empty ?? ""}
          onRetry={page.handleRetry}
        />
      </div>
    </>
  );
}
