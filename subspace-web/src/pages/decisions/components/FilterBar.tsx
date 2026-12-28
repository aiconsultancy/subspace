import { useCallback, useId, useRef } from "react";

import { FoldingFilters } from "@/components/patterns/FoldingFilters.tsx";
import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { useProjectPeople } from "@/integrations/people/queries.ts";
import { sortByName } from "@/integrations/identity/identity.ts";
import { Button } from "@/components/ui/button.tsx";
import { filterCount } from "@/pages/decisions/filters.ts";

import type { ReactNode } from "react";
import type { DecisionFilters } from "@/integrations/decisions/types.ts";
import type { SearchDraft } from "@/components/patterns/use-search-draft.ts";

export interface ProjectChoice {
  readonly key: string;
  readonly name: string;
}

export interface FilterBarProps {
  readonly filters: DecisionFilters;
  readonly search: SearchDraft;
  /** Projects to choose from. */
  readonly projects: readonly ProjectChoice[];
  /** The project filtered to is not one of them, so its key stands for it. */
  readonly projectUnnamed: boolean;
  /** A filter change; `replace` for search typing. */
  readonly onChange: (
    change: Partial<DecisionFilters>,
    options: { readonly replace: boolean },
  ) => void;
  readonly onClear: () => void;
  /** Statuses that go with the filters on a narrow page. */
  readonly moreStatuses: ReactNode;
}

function assigneeNotice(retrying: boolean, available: number) {
  if (retrying) return "Checking assignees…";

  return available > 0
    ? "The assignee list may be incomplete."
    : "Assignees could not be loaded.";
}

/**
 * The log's tools: project, maker, assignee and the search box. The
 * search applies 300 ms after typing stops, or at once on Enter.
 */
export function FilterBar({
  filters,
  search,
  projects,
  projectUnnamed,
  onChange,
  onClear,
  moreStatuses,
}: FilterBarProps) {
  const keys = projects
    .filter(({ key }) => filters.project === null || filters.project === key)
    .map(({ key }) => key);

  const { users, hasError, retrying, retryFailed } = useProjectPeople(
    keys,
    keys.length > 0,
  );

  const choices = sortByName(
    users.map(({ id, displayName }) => ({ id, name: displayName })),
  );

  const selected = filters.assigneeId;
  const noticeId = useId();
  const assignee = useRef<HTMLSelectElement>(null);

  const retryButton = useCallback((button: HTMLButtonElement | null) => {
    if (!button) return;

    return () => {
      if (document.activeElement === button) assignee.current?.focus();
    };
  }, []);

  const maker = useRef<HTMLSelectElement>(null);

  // Without other projects, the select goes as soon as it leaves the project.
  const projectSelect = useCallback((select: HTMLSelectElement | null) => {
    if (!select) return;

    return () => {
      if (document.activeElement === select) maker.current?.focus();
    };
  }, []);

  return (
    <FoldingFilters
      count={filterCount(filters)}
      onClear={onClear}
      search={
        <UrlSearchBox
          label="Search decisions"
          className="w-70 max-w-full min-w-28 @max-filters:flex-1"
          search={search}
        />
      }
      notice={
        hasError ? (
          <>
            <output id={noticeId}>
              {assigneeNotice(retrying, choices.length)}
            </output>
            <Button
              type="button"
              size="sm"
              variant="outline"
              ref={retryButton}
              aria-disabled={retrying}
              onClick={retrying ? undefined : retryFailed}
            >
              Retry assignees
            </Button>
          </>
        ) : null
      }
    >
      {moreStatuses}
      {projects.length > 1 || projectUnnamed ? (
        <>
          <label htmlFor="decisions-project" className="sr-only">
            Project
          </label>
          <NativeSelect
            ref={projectSelect}
            id="decisions-project"
            className="w-auto max-w-[200px]"
            value={filters.project ?? ""}
            onChange={(event) => {
              onChange(
                {
                  project:
                    event.target.value === "" ? null : event.target.value,
                },
                { replace: false },
              );
            }}
          >
            <option value="">All projects</option>
            {projectUnnamed && filters.project !== null ? (
              <option value={filters.project}>{filters.project}</option>
            ) : null}
            {projects.map((project) => (
              <option key={project.key} value={project.key}>
                {project.name}
              </option>
            ))}
          </NativeSelect>
        </>
      ) : null}
      <label htmlFor="decisions-maker" className="sr-only">
        Proposed by
      </label>
      <NativeSelect
        ref={maker}
        id="decisions-maker"
        className="w-auto max-w-[200px]"
        value={filters.maker ?? ""}
        onChange={(event) => {
          const { value } = event.target;

          onChange(
            { maker: value === "human" || value === "agent" ? value : null },
            { replace: false },
          );
        }}
      >
        <option value="">Proposed by anyone</option>
        <option value="human">Proposed by people</option>
        <option value="agent">Proposed by agents</option>
      </NativeSelect>
      <NativeSelect
        ref={assignee}
        aria-label="Assignee"
        aria-describedby={hasError ? noticeId : undefined}
        className="w-auto max-w-[200px]"
        value={filters.assignedToMe ? "mine" : (selected ?? "")}
        onChange={(event) => {
          onChange(
            { assigneeId: event.target.value || null, assignedToMe: false },
            { replace: false },
          );
        }}
      >
        <option value="">Any assignee</option>
        {filters.assignedToMe ? (
          <option value="mine" disabled>
            Assigned to me
          </option>
        ) : null}
        {selected !== null && !choices.some(({ id }) => id === selected) ? (
          <option value={selected}>Selected assignee</option>
        ) : null}
        {choices.map(({ id, name }) => (
          <option key={id} value={id}>
            {name}
          </option>
        ))}
      </NativeSelect>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-pressed={filters.assignedToMe}
        className="aria-pressed:bg-primary/12 aria-pressed:text-strong"
        onClick={() => {
          onChange(
            { assignedToMe: !filters.assignedToMe, assigneeId: null },
            { replace: false },
          );
        }}
      >
        Assigned to me
      </Button>
    </FoldingFilters>
  );
}
