import { FoldingFilters } from "@/components/patterns/FoldingFilters.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";

import {
  defaultEvidenceFilters,
  evidenceAuthors,
  evidenceGroupings,
  evidenceStates,
} from "./filters.ts";

import type { ProjectEvidenceFilters as Filters } from "@/integrations/project-evidence/types.ts";
import type { LoadedProjectSelection } from "@/integrations/projects/selection.ts";
import type { SearchDraft } from "@/components/patterns/use-search-draft.ts";

interface ProjectEvidenceFiltersProps {
  readonly selection: LoadedProjectSelection;
  readonly filters: Filters;
  readonly search: SearchDraft;
  readonly onProject: ((key: string) => void) | undefined;
  readonly onChange: (filters: Partial<Filters>, replace?: boolean) => void;
  readonly onClear: () => void;
}

/**
 * The project picker, state tabs, grouping, author and search. A narrow page
 * folds the grouping and author.
 */
export function ProjectEvidenceFilters({
  selection,
  filters,
  search,
  onProject,
  onChange,
  onClear,
}: ProjectEvidenceFiltersProps) {
  return (
    <div className="@container flex flex-wrap items-center gap-x-4 gap-y-2">
      {onProject ? (
        <ProjectSelect
          selection={selection}
          onSelect={onProject}
          className="max-w-full @max-filters:flex-auto"
        />
      ) : null}
      <ToggleTabs
        label="State"
        items={evidenceStates}
        current={filters.state}
        onSelect={(state) => {
          onChange({ state });
        }}
      />
      <FoldingFilters
        className="sm:ml-auto"
        count={Number(filters.addedBy !== defaultEvidenceFilters.addedBy)}
        onClear={onClear}
        search={
          <UrlSearchBox
            label="Search evidence"
            className="w-52 max-w-full min-w-28 @max-filters:flex-1"
            search={search}
            maxLength={200}
          />
        }
      >
        <NativeSelect
          aria-label="Group by"
          value={filters.groupBy}
          onChange={(event) => {
            const groupBy = evidenceGroupings.find(
              ({ id }) => id === event.target.value,
            )?.id;

            if (groupBy !== undefined) onChange({ groupBy });
          }}
        >
          {evidenceGroupings.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </NativeSelect>
        <NativeSelect
          aria-label="Added by"
          value={filters.addedBy}
          onChange={(event) => {
            const addedBy = evidenceAuthors.find(
              ({ id }) => id === event.target.value,
            )?.id;

            if (addedBy !== undefined) onChange({ addedBy });
          }}
        >
          {evidenceAuthors.map(({ id, label }) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </NativeSelect>
      </FoldingFilters>
    </div>
  );
}
