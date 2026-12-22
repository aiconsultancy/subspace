import { Button } from "@/components/ui/button.tsx";
import { readIssueType } from "@/lib/issue-type.ts";
import {
  readIssueAssignee,
  readIssuePriority,
} from "@/pages/issues/filters.ts";

import { FilterSelect } from "./FilterSelect.tsx";

import type { Option } from "./FilterSelect.tsx";
import type { IssueFilters } from "@/pages/issues/filters.ts";
import type { FilterFields } from "@/pages/issues/query.ts";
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

export interface FiltersPanelProps {
  readonly filters: IssueFilters;
  readonly trackersOnly?: boolean | undefined;
  readonly onChange: (patch: IssueFilters) => void;
  readonly onClear: () => void;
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
  trackersOnly,
  onChange,
  onClear,
  labels,
  owners,
  fields,
  activeCount,
}: FiltersPanelProps) {
  const labelOptions: Option[] = [
    { value: "", label: "Any label" },
    ...labels.map((label) => ({ value: label.id, label: label.name })),
  ];

  if (
    filters.label !== undefined &&
    !labels.some((label) => label.id === filters.label)
  )
    labelOptions.push({ value: filters.label, label: "Selected label" });

  return (
    <div
      id="issue-filters"
      className="flex flex-wrap items-end gap-4 rounded-lg border border-line bg-background p-4"
    >
      {trackersOnly ? null : (
        <FilterSelect
          label="Type"
          value={filters.type ?? ""}
          options={typeOptions}
          onChange={(value) => {
            onChange({ type: readIssueType(value) });
          }}
        />
      )}
      <FilterSelect
        label="Priority"
        value={filters.priority === undefined ? "" : String(filters.priority)}
        options={priorityOptions}
        onChange={(value) => {
          onChange({ priority: readIssuePriority(value) });
        }}
      />
      {fields.assignee ? (
        <FilterSelect
          label="Assignee"
          value={filters.assignee ?? ""}
          options={assigneeOptions}
          onChange={(value) => {
            onChange({ assignee: readIssueAssignee(value) });
          }}
        />
      ) : null}
      {fields.owner ? (
        <FilterSelect
          label="Owner"
          value={filters.owner ?? ""}
          options={ownerOptions}
          group={{ label: "People", options: owners }}
          onChange={(value) => {
            onChange({ owner: value || undefined });
          }}
        />
      ) : null}
      <FilterSelect
        label="Label"
        value={filters.label ?? ""}
        options={labelOptions}
        onChange={(value) => {
          onChange({ label: value || undefined });
        }}
      />
      <Button
        variant="ghost"
        size="sm"
        disabled={activeCount === 0 && filters.q === undefined}
        onClick={onClear}
      >
        Clear filters
      </Button>
    </div>
  );
}
