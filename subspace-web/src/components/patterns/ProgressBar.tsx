import { cn } from "cn";

export interface ProgressBarProps {
  readonly done: number;
  readonly total: number;
  /** An accessible name, such as "Sub-issues done". */
  readonly label?: string;
  /** 64px in rows (default), 120px, or the available width. */
  readonly size?: "sm" | "md" | "fill";
  /** The caption beside the bar. */
  readonly caption?: "short" | "long" | "percent" | "none";
  /** What assistive technology reads; "3 of 5 done" by default. */
  readonly valueText?: string;
}

const widths = { sm: "w-16", md: "w-30", fill: "w-full" } as const;

/** Done out of total as a thin bar with a caption. */
export function ProgressBar({
  done,
  total,
  label,
  size = "sm",
  caption = "short",
  valueText,
}: ProgressBarProps) {
  const max = Math.max(0, total);
  const now = Math.min(Math.max(0, done), max);
  const percent = max === 0 ? 0 : Math.round((now / max) * 100);

  const captions = {
    short: `${now} of ${max}`,
    long: `${now} of ${max} done`,
    percent: `${percent}%`,
    none: "",
  };

  return (
    <span
      className={cn(
        "inline-flex items-center gap-2",
        size === "fill" && "w-full",
      )}
    >
      <progress
        aria-label={label}
        aria-valuetext={valueText ?? `${now} of ${max} done`}
        max={max === 0 ? 1 : max}
        value={now}
        className={cn(
          "block h-1.5 appearance-none overflow-hidden rounded-full border-0 bg-line [&::-moz-progress-bar]:rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-line [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary [&::-webkit-progress-value]:transition-[width] [&::-webkit-progress-value]:duration-400",
          widths[size],
        )}
      />
      {caption === "none" ? null : (
        <span
          aria-hidden="true"
          className="text-xs whitespace-nowrap text-muted-foreground"
        >
          {captions[caption]}
        </span>
      )}
    </span>
  );
}
