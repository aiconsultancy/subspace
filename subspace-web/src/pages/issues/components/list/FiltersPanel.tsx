import { Button } from "@/components/ui/button.tsx";
import { activeFilterCount } from "@/integrations/issues/query.ts";

import { FilterSelect } from "./FilterSelect.tsx";

import type { Option } from "./FilterSelect.tsx";
import type { IssueFilters } from "@/integrations/issues/query.ts";
import type { Label } from "@/integrations/issues/types.ts";

const typeOptions: readonly Option[] = [
  { value: "", label: "Issues and trackers" },
  { value: "issue", label: "Issues" },
  { value: "tracker", label: "Trackers" },
];

const priorityOptions: readonly Option[] = [
  { value: "", label: "Any priority" },
  { value: "1", label: "Urgent" },
  { value: "2", label: "High" },
  { value: "3", label: "Medium" },
  { value: "4", label: "Low" },
  { value: "0", label: "No priority" },
];

const assigneeOptions: readonly Option[] = [
  { value: "", label: "Anyone" },
  { value: "me", label: "Assigned to me" },
  { value: "none", label: "Unassigned" },
];

function readType(value: string): IssueFilters["type"] {
  return value === "issue" || value === "tracker" ? value : "";
}

function readAssignee(value: string): IssueFilters["assignee"] {
  return value === "me" || value === "none" ? value : "";
}

export interface FiltersPanelProps {
  readonly filters: IssueFilters;
  readonly onChange: (filters: IssueFilters) => void;
  /** The label catalogue, by name. */
  readonly labels: readonly Label[];
  /** Project issues filter by assignee; My issues' tabs already say who. */
  readonly showAssignee: boolean;
}

/** The toolbar's filters: type, priority, (assignee,) label, and Clear filters. */
export function FiltersPanel({
  filters,
  onChange,
  labels,
  showAssignee,
}: FiltersPanelProps) {
  const labelOptions: Option[] = [
    { value: "", label: "Any label" },
    ...labels.map((label) => ({ value: label.id, label: label.name })),
  ];

  return (
    <div
      id="issue-filters"
      className="flex flex-wrap items-end gap-4 rounded-lg border border-line bg-background p-4"
    >
      <FilterSelect
        label="Type"
        value={filters.type}
        options={typeOptions}
        onChange={(value) => {
          onChange({ ...filters, type: readType(value) });
        }}
      />
      <FilterSelect
        label="Priority"
        value={filters.priority}
        options={priorityOptions}
        onChange={(value) => {
          onChange({ ...filters, priority: value });
        }}
      />
      {showAssignee ? (
        <FilterSelect
          label="Assignee"
          value={filters.assignee}
          options={assigneeOptions}
          onChange={(value) => {
            onChange({ ...filters, assignee: readAssignee(value) });
          }}
        />
      ) : null}
      <FilterSelect
        label="Label"
        value={filters.label}
        options={labelOptions}
        onChange={(value) => {
          onChange({ ...filters, label: value });
        }}
      />
      <Button
        variant="ghost"
        size="sm"
        disabled={activeFilterCount(filters) === 0}
        onClick={() => {
          onChange({
            ...filters,
            type: "",
            priority: "",
            assignee: "",
            label: "",
          });
        }}
      >
        Clear filters
      </Button>
    </div>
  );
}
