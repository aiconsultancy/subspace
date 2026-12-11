import { Button } from "@/components/ui/button.tsx";

import { FilterSelect } from "./FilterSelect.tsx";

import type { Option } from "./FilterSelect.tsx";
import type { FilterFields, IssueFilters } from "@/pages/issues/query.ts";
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

const ownerOptions: readonly Option[] = [
  { value: "", label: "Anyone" },
  { value: "me", label: "Owned by me" },
  { value: "none", label: "No owner" },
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
  /** The people other than the viewer who may own issues, by name. */
  readonly owners: readonly Option[];
  /** The people filters this list offers. */
  readonly fields: FilterFields;
  /** How many of the filters apply; Clear filters is off at none. */
  readonly activeCount: number;
}

/** The toolbar's filters: type, priority, (assignee, owner,) label, and Clear filters. */
export function FiltersPanel({
  filters,
  onChange,
  labels,
  owners,
  fields,
  activeCount,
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
      {fields.assignee ? (
        <FilterSelect
          label="Assignee"
          value={filters.assignee}
          options={assigneeOptions}
          onChange={(value) => {
            onChange({ ...filters, assignee: readAssignee(value) });
          }}
        />
      ) : null}
      {fields.owner ? (
        <FilterSelect
          label="Owner"
          value={filters.owner}
          options={ownerOptions}
          group={{ label: "People", options: owners }}
          onChange={(value) => {
            onChange({ ...filters, owner: value });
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
        disabled={activeCount === 0}
        onClick={() => {
          onChange({
            ...filters,
            type: "",
            priority: "",
            assignee: "",
            owner: "",
            label: "",
          });
        }}
      >
        Clear filters
      </Button>
    </div>
  );
}
