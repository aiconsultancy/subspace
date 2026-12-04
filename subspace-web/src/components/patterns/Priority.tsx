import { cn } from "cn";

import { priorityLabel } from "@/lib/format/statuses.ts";

export interface PriorityProps {
  /** 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
  readonly priority: number;
  /** Print the wording after the glyph. */
  readonly showLabel?: boolean;
}

const lit: Readonly<Record<number, number>> = { 2: 3, 3: 2, 4: 1 };

function glyph(priority: number) {
  if (priority === 1)
    return (
      <>
        <rect x="1" y="1" width="14" height="14" rx="3" fill="currentColor" />
        <path
          d="M8 4.5v4.5M8 11.5v.01"
          className="stroke-background"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </>
    );

  const bars = lit[priority];

  if (bars === undefined)
    return (
      <path
        d="M2 8h2.5M6.75 8h2.5M11.5 8H14"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        className="text-muted-foreground"
      />
    );

  return [0, 1, 2].map((index) => (
    <rect
      key={index}
      x={2 + index * 4.5}
      y={10 - index * 3}
      width="3"
      height={4 + index * 3}
      rx="1"
      fill="currentColor"
      opacity={index < bars ? 1 : 0.35}
    />
  ));
}

/**
 * Priority as a glyph: urgent is a filled square with "!", high to low are
 * three rising bars with 3, 2 or 1 lit, none is three dashes.
 */
export function Priority({ priority, showLabel = false }: PriorityProps) {
  const label = priorityLabel(priority);

  return (
    <span className="inline-flex items-center gap-1.5">
      <svg
        width="16"
        height="16"
        viewBox="0 0 16 16"
        role={showLabel ? undefined : "img"}
        aria-label={showLabel ? undefined : label}
        aria-hidden={showLabel ? true : undefined}
        className={cn(
          "shrink-0",
          priority === 1 ? "text-danger" : "text-foreground",
        )}
      >
        {showLabel ? null : <title>{label}</title>}
        {glyph(priority)}
      </svg>
      {showLabel ? <span className="text-[13px]">{label}</span> : null}
    </span>
  );
}
