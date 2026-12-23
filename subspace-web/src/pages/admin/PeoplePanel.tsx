import { useProjectDirectory } from "@/integrations/projects/directory.ts";
import { projectAccess } from "./project-access.ts";
import { sortByName } from "@/integrations/identity/identity.ts";
import { panelFrameClass } from "@/components/patterns/classes.ts";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { PeopleTable } from "./PeopleTable.tsx";
import { RefreshNotice } from "@/components/patterns/RefreshNotice.tsx";

import type { PeoplePageState } from "./use-people-page.ts";

/** The People panel: its count, the filter and the table. */
export function PeoplePanel({ page }: { readonly page: PeoplePageState }) {
  const { scoped, canInspect, initiativeIndex, rows, projectId } = page;
  const directory = useProjectDirectory();

  const projects = canInspect
    ? sortByName(
        (directory.data ?? []).filter(
          (project) =>
            project.access?.canManageMembers === true || project.archived,
        ),
      )
    : [];

  const selected = projects.find((project) => project.id === projectId);

  const chain = selected?.initiativeId
    ? initiativeIndex.chainOf(selected.initiativeId)
    : [];

  const incomplete =
    selected !== undefined &&
    (chain.at(-1)?.parentId !== null ||
      rows.some(
        (person) => !person.projectMemberships || !person.initiativeMemberships,
      ));

  const access =
    selected && !incomplete
      ? new Map(
          rows.flatMap((person) => {
            const role = projectAccess(person, selected, chain, scoped);

            return role ? [[person.id, role] as const] : [];
          }),
        )
      : null;

  const members =
    access === null ? rows : rows.filter((person) => access.has(person.id));

  const shown =
    access === null
      ? page.shown
      : page.shown.filter((person) => access.has(person.id));

  return (
    <section aria-labelledby="people-h" className={panelFrameClass}>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 pt-4 pb-2 sm:px-5">
        <h2 id="people-h" className="text-heading font-semibold text-strong">
          People{" "}
          <span className="font-normal text-muted-foreground tabular-nums">
            {incomplete ? "—" : members.length}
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
      <RefreshNotice
        failed={page.refreshFailed || (page.canInspect && directory.isError)}
      />
      {incomplete ? (
        <p role="alert" className="px-5 py-3">
          The full membership or initiative chain is unavailable. Choose another
          project or refresh the page.
        </p>
      ) : (
        <>
          {selected ? (
            <p className="px-5 pb-3 text-muted-foreground text-sm">
              {page.scoped
                ? "A direct project role replaces the nearest initiative role."
                : "Everyone has organisation access. Saved roles apply in scoped mode."}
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
  );
}
