import { cn } from "cn";

export interface SkeletonProps {
  /** Rows (lists), cards (grids), text lines (default) or one block. */
  readonly variant?: "rows" | "cards" | "text" | "block";
  /** How many rows, cards or lines (default 3, at least 1). */
  readonly count?: number;
  /** For `block`: its height in pixels (default 120). */
  readonly height?: number;
  /** What is loading, for screen readers (default "Loading"). */
  readonly label?: string;
}

const textWidths = ["72%", "58%", "84%", "64%", "77%", "52%", "69%", "80%"];

const bone = "animate-pulse rounded-sm bg-primary/10";

function rows(count: number) {
  return (
    <div className="overflow-hidden rounded-lg border border-line">
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="flex h-9 items-center gap-3 border-t border-line px-4 first:border-t-0"
        >
          <span className={cn(bone, "size-4 rounded-full")} />
          <span className={cn(bone, "h-3 w-13")} />
          <span
            className={cn(bone, "h-3")}
            style={{ width: textWidths[index % textWidths.length] }}
          />
          <span className={cn(bone, "ml-auto size-5 rounded-full")} />
        </div>
      ))}
    </div>
  );
}

function cards(count: number) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-3">
      {Array.from({ length: count }, (_, index) => (
        <div
          key={index}
          className="flex min-h-24 flex-col gap-2 rounded-lg border border-line p-4"
        >
          <span className={cn(bone, "h-3 w-13")} />
          <span className={cn(bone, "h-3 w-4/5")} />
          <span className={cn(bone, "h-3 w-2/5")} />
        </div>
      ))}
    </div>
  );
}

/**
 * A placeholder while a view loads for the first time. Never shown on a
 * refresh: refreshes keep the last data on screen.
 */
export function Skeleton({
  variant = "text",
  count = 3,
  height = 120,
  label = "Loading",
}: SkeletonProps) {
  const total = Math.max(1, Math.floor(count));

  return (
    <output aria-busy="true" className="block">
      <span className="sr-only">{label}</span>
      {variant === "rows" ? rows(total) : null}
      {variant === "cards" ? cards(total) : null}
      {variant === "block" ? (
        <div className={cn(bone, "w-full rounded-xl")} style={{ height }} />
      ) : null}
      {variant === "text" ? (
        <div className="flex flex-col gap-2.5">
          {Array.from({ length: total }, (_, index) => (
            <span
              key={index}
              className={cn(bone, "h-3")}
              style={{ width: index === total - 1 ? "55%" : "100%" }}
            />
          ))}
        </div>
      ) : null}
    </output>
  );
}
