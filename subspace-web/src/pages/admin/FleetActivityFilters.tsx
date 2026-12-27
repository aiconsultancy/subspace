import { useRef } from "react";

import { FoldingFilters } from "@/components/patterns/FoldingFilters.tsx";
import { FormField } from "@/components/patterns/FormField.tsx";
import { ToggleTabs } from "@/components/patterns/ToggleTabs.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input, NativeSelect } from "@/components/ui/input.tsx";

import { activityRepository, repositoryLimit } from "./activity-repository.ts";
import { outcomes } from "./use-fleet-activity.ts";

import type { FleetActivity } from "./use-fleet-activity.ts";

const outcomeTabs = [
  { id: "all", label: "All activity" },
  ...Object.entries(outcomes).map(([id, label]) => ({ id, label })),
];

/**
 * What the timeline shows: an outcome, an event type and a repository. A
 * narrow page folds the last two.
 */
export function FleetActivityFilters({
  filters,
  update,
}: Pick<FleetActivity, "filters" | "update">) {
  const form = useRef<HTMLFormElement>(null);

  function handleClear() {
    // A draft alone does not change the applied repository or remount the input.
    form.current?.reset();
    update({ kind: undefined, outcome: undefined, repository: undefined });
  }

  return (
    <div className="@container flex flex-col gap-3">
      <ToggleTabs
        label="Outcome"
        items={outcomeTabs}
        current={filters.outcome ?? "all"}
        onSelect={(outcome) => {
          update({ outcome: outcome === "all" ? undefined : outcome });
        }}
      />
      <FoldingFilters
        count={
          Number(filters.kind !== undefined) +
          Number(filters.subject !== undefined)
        }
        onClear={handleClear}
      >
        <form
          ref={form}
          className="flex flex-wrap items-end gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("repository");

            if (typeof value === "string")
              update({ repository: activityRepository(value) });
          }}
        >
          <FormField id="fleet-activity-kind" label="Event type">
            <NativeSelect
              id="fleet-activity-kind"
              value={filters.kind ?? ""}
              onChange={(event) => {
                update({ kind: event.target.value || undefined });
              }}
            >
              <option value="">All types</option>
              <option value="repository.checkout">Repository checkout</option>
            </NativeSelect>
          </FormField>
          <FormField id="fleet-activity-repository" label="Repository">
            <Input
              id="fleet-activity-repository"
              placeholder="owner/repo"
              maxLength={repositoryLimit}
              key={filters.subject ?? ""}
              name="repository"
              defaultValue={filters.subject ?? ""}
            />
          </FormField>
          <Button type="submit" size="sm" variant="outline">
            Apply
          </Button>
          {/* A narrow page has Clear beside the Filters button. */}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="@max-filters:hidden"
            onClick={handleClear}
          >
            Clear filters
          </Button>
        </form>
      </FoldingFilters>
    </div>
  );
}
