import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { UrlSearchBox } from "@/components/patterns/UrlSearchBox.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";
import { ProjectSelect } from "@/pages/projects/ProjectSelect.tsx";

import {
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
  readonly onProject: (key: string) => void;
  readonly onChange: (filters: Partial<Filters>, replace?: boolean) => void;
}

/** The project picker, state tabs, grouping, author and search. */
export function ProjectEvidenceFilters({
  selection,
  filters,
  search,
  onProject,
  onChange,
}: ProjectEvidenceFiltersProps) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <ProjectSelect
        selection={selection}
        onSelect={onProject}
        className="max-w-full"
      />
      <ToggleTabs
        label="State"
        items={evidenceStates}
        current={filters.state}
        onSelect={(state) => {
          onChange({ state });
        }}
      />
      <div className="flex flex-wrap items-center gap-2 sm:ml-auto">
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
        <UrlSearchBox
          label="Search evidence"
          className="w-52 max-w-full"
          search={search}
          maxLength={200}
        />
      </div>
    </div>
  );
}
