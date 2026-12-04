import { cn } from "cn";

import { stateTypeLabel } from "@/lib/format/statuses.ts";

import type { StateType } from "@/lib/format/statuses.ts";

export interface StateIconProps {
  readonly type: StateType;
  /** The workflow state's own name; defaults to the type's ("In progress"). */
  readonly name?: string;
  /** 16 in rows (default), 12 in reference tiles. */
  readonly size?: 12 | 16;
}

function glyph(type: StateType) {
  switch (type) {
    case "triage":
    case "backlog": {
      return (
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeDasharray="2.4 2"
        />
      );
    }

    case "unstarted": {
      return (
        <circle
          cx="8"
          cy="8"
          r="6"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
        />
      );
    }

    case "started": {
      return (
        <>
          <circle
            cx="8"
            cy="8"
            r="6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          />
          <path d="M8 4a4 4 0 010 8z" fill="currentColor" />
        </>
      );
    }

    case "completed": {
      return (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path
            d="M5 8.2l2 2 4-4"
            fill="none"
            className="stroke-background"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    }

    case "canceled":
    case "duplicate": {
      return (
        <>
          <circle cx="8" cy="8" r="7" fill="currentColor" />
          <path
            d="M5.5 5.5l5 5M10.5 5.5l-5 5"
            className="stroke-background"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </>
      );
    }
  }
}

const colours: Readonly<Partial<Record<StateType, string>>> = {
  started: "text-warning",
  completed: "text-success",
  canceled: "text-muted-foreground",
  duplicate: "text-muted-foreground",
};

/**
 * An issue's state as a small glyph: a dashed ring for triage and backlog,
 * a ring for todo, half-filled for in progress, a tick for done and a cross
 * for cancelled or duplicate. Its accessible name is the state's name.
 */
export function StateIcon({ type, name, size = 16 }: StateIconProps) {
  const label = name ?? stateTypeLabel(type);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      role="img"
      aria-label={label}
      className={cn("shrink-0", colours[type] ?? "text-foreground")}
    >
      <title>{label}</title>
      {glyph(type)}
    </svg>
  );
}
