import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";

import { AwaitingAccess } from "./AwaitingAccess.tsx";
import { PeopleTable } from "./PeopleTable.tsx";
import { useProjectAccessView } from "./use-project-access-view.ts";

import type { PeoplePageState } from "./use-people-page.ts";

/** The People panel: its count, the filter and the table. */
export function PeoplePanel({ page }: { readonly page: PeoplePageState }) {
  const {
    projects,
    selected,
    incomplete,
    access,
    shown,
    count,
    loading,
    refreshFailed,
  } = useProjectAccessView(page);

  const rule = page.scoped
    ? "A direct project role replaces the nearest initiative role."
    : "Everyone has organisation access. Saved roles apply in scoped mode.";

  return (
    <>
      {selected === undefined ? (
        <AwaitingAccess
          people={page.waiting}
          hidden={page.hidden}
          onGive={page.handleGive}
          onDismiss={(person) => {
            page.dismissed.dismiss(person.id);
          }}
          onShowAgain={page.dismissed.handleShowAgain}
        />
      ) : null}

      <section aria-labelledby="people-h" className={panelFrameClass}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 pb-2 sm:px-5">
          <h2 id="people-h" className="text-heading font-semibold text-strong">
            People{" "}
            <span className="font-normal text-muted-foreground tabular-nums">
              {incomplete ? "—" : count}
              {page.morePeople ? "+" : null}
            </span>
          </h2>
          {page.canInspect ? (
            <NativeSelect
              className="max-w-72"
              aria-label="Filter by project"
              value={selected?.id ?? ""}
              onChange={(event) => {
                page.handleSelectProject(event.currentTarget.value);
              }}
            >
              <option value="">All projects and people</option>
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name} ({project.key})
                  {project.archived ? " · Archived" : ""}
                </option>
              ))}
            </NativeSelect>
          ) : null}
          <Input
            type="search"
            placeholder="Filter people"
            aria-label="Filter people"
            className="max-w-60"
            value={page.filter}
            onChange={(event) => {
              page.setFilter(event.target.value);
            }}
          />
        </div>
        <RefreshNotice failed={refreshFailed} />
        {loading ? (
          <output className="px-5">Loading saved project roles…</output>
        ) : null}
        {incomplete && !loading ? (
          <p role="alert" className="px-5 py-3">
            The full membership or initiative chain is unavailable. Choose
            another project or refresh the page.
          </p>
        ) : null}
        {incomplete ? null : (
          <>
            {selected ? (
              <p className="px-5 pb-3 text-muted-foreground text-sm">
                {selected.initiativeId === null
                  ? "Saved grants do not give scoped access until the project belongs to an initiative."
                  : rule}
                {selected.archived
                  ? " This project is archived. You can only remove direct roles."
                  : null}
              </p>
            ) : null}
            <PeopleTable
              projectAccess={access}
              people={shown}
              initiatives={page.initiativeIndex}
              adminIds={page.adminIds}
              readOnlyAdminIds={page.readOnlyAdminIds}
              label={selected ? `Members of ${selected.name}` : "People table"}
              onChange={page.handleChangeAccess}
            />
          </>
        )}
        {page.morePeople ? (
          <div className="p-4">
            <Button
              size="sm"
              type="button"
              variant="outline"
              onClick={page.handleLoadMore}
              disabled={page.loadingMore}
            >
              {page.moreFailed ? "Retry loading people" : "Load more people"}
            </Button>
            <p className="mt-2 text-sm text-muted-foreground">
              The filter only includes people loaded so far.
            </p>
          </div>
        ) : null}
      </section>
    </>
  );
}
