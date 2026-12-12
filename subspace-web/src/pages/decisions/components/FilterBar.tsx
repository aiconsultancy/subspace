import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { Button } from "@/components/ui/button.tsx";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";
import type { SearchDraft } from "@/components/patterns/use-search-draft.ts";

export interface ProjectChoice {
  readonly key: string;
  readonly name: string;
}

export interface FilterBarProps {
  readonly filters: DecisionFilters;
  readonly search: SearchDraft;
  /** Projects to choose from; the select shows only with more than one. */
  readonly projects: readonly ProjectChoice[];
  /** A filter change; `replace` for search typing. */
  readonly onChange: (
    change: Partial<DecisionFilters>,
    options: { readonly replace: boolean },
  ) => void;
}

/**
 * The log's tools: project, maker, Assigned to me and the search box. The
 * search applies 300 ms after typing stops, or at once on Enter.
 */
export function FilterBar({
  filters,
  search,
  projects,
  onChange,
}: FilterBarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {projects.length > 1 ? (
        <>
          <label htmlFor="decisions-project" className="sr-only">
            Project
          </label>
          <NativeSelect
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
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-pressed={filters.assignedToMe}
        className="aria-pressed:bg-primary/12 aria-pressed:text-strong"
        onClick={() => {
          onChange({ assignedToMe: !filters.assignedToMe }, { replace: false });
        }}
      >
        Assigned to me
      </Button>
      <UrlSearchBox
        label="Search decisions"
        className="w-70 max-w-full"
        search={search}
      />
    </div>
  );
}
