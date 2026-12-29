import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { NativeSelect } from "@/components/ui/input.tsx";

import { filters } from "./groups.ts";

import type { Project } from "@/integrations/projects/types.ts";
import type { SearchFilter } from "./groups.ts";

interface SearchFiltersProps {
  /** Offer documents alone; an API without them refuses the filter. */
  readonly documents: boolean;
  readonly filter: SearchFilter;
  readonly project: string;
  readonly projects: readonly Project[];
  readonly onFilter: (filter: SearchFilter) => void;
  readonly onProject: (key: string) => void;
}

export function SearchFilters({
  documents,
  filter,
  project,
  projects,
  onFilter,
  onProject,
}: SearchFiltersProps) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <ToggleTabs
        label="Result type"
        items={filters.filter(({ id }) => documents || id !== "document")}
        current={filter}
        onSelect={onFilter}
      />
      <NativeSelect
        className="max-w-full"
        aria-label="Search project"
        value={project}
        onChange={(event) => {
          onProject(event.target.value);
        }}
      >
        <option value="">All projects</option>
        {projects.map(({ id, key, name }) => (
          <option key={id} value={key}>
            {name}
          </option>
        ))}
      </NativeSelect>
    </div>
  );
}
