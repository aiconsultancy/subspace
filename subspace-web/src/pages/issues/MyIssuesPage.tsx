import { getRouteApi } from "@tanstack/react-router";

import { PageHeader } from "@/components/patterns/PageHeader.tsx";
import { OutsideInitiative } from "@/pages/projects/OutsideInitiative.tsx";

import { MyIssuesList } from "./MyIssuesList.tsx";
import { NewIssueAction } from "./components/NewIssueAction.tsx";
import { ReadOnlyNote } from "./components/list/ReadOnlyNote.tsx";
import { useIssueSearch, useListControls } from "./use-list-controls.ts";
import { useMyIssues } from "./use-my-issues.ts";

const route = getRouteApi("/_shell/issues/mine");

/** My issues: what the person is assigned, owns or follows, in every project. */
export function MyIssuesPage() {
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const controls = useListControls();
  const page = useMyIssues(search.tab, search.project, controls);
  const searchDraft = useIssueSearch(page.applied.q, page.handleFiltersChange);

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
            projectKey={page.project?.key ?? null}
          />
        }
      />
      <OutsideInitiative initiativeId={page.linkedInitiativeId} />
      <div className="flex flex-col gap-4">
        {page.readOnlyNames === null ? null : (
          <ReadOnlyNote names={page.readOnlyNames} />
        )}
        <MyIssuesList
          page={page}
          controls={controls}
          search={searchDraft}
          onSelectTab={(tab) => {
            void navigate({ search: (previous) => ({ ...previous, tab }) });
          }}
          onSelectProject={(project) => {
            void navigate({ search: (previous) => ({ ...previous, project }) });
          }}
        />
      </div>
    </>
  );
}
