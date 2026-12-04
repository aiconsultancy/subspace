import { useEffect, useRef, useState } from "react";

import { inputClass } from "@/pages/decisions/field-styles.ts";
import { Button } from "@/components/ui/button.tsx";

import type { DecisionFilters } from "@/integrations/decisions/types.ts";

/* Typing waits this long before the search applies. */
const searchDelayMs = 300;

export interface ProjectChoice {
  readonly key: string;
  readonly name: string;
}

export interface FilterBarProps {
  readonly filters: DecisionFilters;
  /** Projects to choose from; the select shows only with more than one. */
  readonly projects: readonly ProjectChoice[];
  readonly lifecycle: boolean;
  /** A filter change; `replace` for search typing. */
  readonly onChange: (
    change: Partial<DecisionFilters>,
    options: { readonly replace: boolean },
  ) => void;
}

/* The tools size to their content, so the row wraps only when it must. */
const toolClass = inputClass.replace("w-full ", "");

const selectClass = `${toolClass} w-auto max-w-[200px] pr-7`;

/**
 * The log's tools: project, maker, Assigned to me and the search box. The
 * search applies 300 ms after typing stops, or at once on Enter.
 */
export function FilterBar({
  filters,
  projects,
  lifecycle,
  onChange,
}: FilterBarProps) {
  const [text, setText] = useState(filters.q);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Show the address's search after navigation, unless typing is pending.
  useEffect(() => {
    if (pending.current === null) setText(filters.q);
  }, [filters.q]);

  useEffect(
    () => () => {
      if (pending.current !== null) clearTimeout(pending.current);
    },
    [],
  );

  const apply = (value: string) => {
    if (pending.current !== null) clearTimeout(pending.current);

    pending.current = null;

    if (value.trim() !== filters.q)
      onChange({ q: value.trim() }, { replace: true });
  };

  const type = (value: string) => {
    setText(value);

    if (pending.current !== null) clearTimeout(pending.current);

    pending.current = setTimeout(() => {
      apply(value);
    }, searchDelayMs);
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {projects.length > 1 ? (
        <>
          <label htmlFor="decisions-project" className="sr-only">
            Project
          </label>
          <select
            id="decisions-project"
            className={selectClass}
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
          </select>
        </>
      ) : null}
      <label htmlFor="decisions-maker" className="sr-only">
        Proposed by
      </label>
      <select
        id="decisions-maker"
        className={selectClass}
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
      </select>
      {lifecycle ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-pressed={filters.assignedToMe}
          className="aria-pressed:bg-primary/12 aria-pressed:text-strong"
          onClick={() => {
            onChange(
              { assignedToMe: !filters.assignedToMe },
              { replace: false },
            );
          }}
        >
          Assigned to me
        </Button>
      ) : null}
      <input
        type="search"
        aria-label="Search decisions"
        placeholder="Search decisions"
        className={`${toolClass} w-70 max-w-full`}
        value={text}
        onChange={(event) => {
          type(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply(text);
          }
        }}
      />
    </div>
  );
}
