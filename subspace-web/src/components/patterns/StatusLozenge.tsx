import { cn } from "cn";

import { describeStatus } from "@/lib/format/statuses.ts";

import type { StatusKind, Tone } from "@/lib/format/statuses.ts";

export interface StatusLozengeProps {
  /** Which wording table: project, health, decision, issue or milestone. */
  readonly kind: StatusKind;
  /** The API value, such as "atRisk" or "started". */
  readonly value: string;
  /** Wording to show instead (a workflow state's own name). */
  readonly label?: string;
  /** Colour to use instead of the kind's. */
  readonly tone?: Tone;
}

/*
 * In the light theme a tinted fill takes the coloured text below 4.5:1, so
 * the pill is outlined on the page colour there and tinted only in dark.
 */
const tones: Readonly<Record<Tone, string>> = {
  neutral: "bg-muted text-foreground ring-line",
  info: "bg-background text-info ring-info/35 dark:bg-info/12",
  success: "bg-background text-success ring-success/35 dark:bg-success/12",
  warning: "bg-background text-warning ring-warning/35 dark:bg-warning/12",
  error: "bg-background text-danger ring-danger/35 dark:bg-danger/12",
};

/**
 * A status as a small pill. Unknown values are humanised ("atRisk" → "At
 * risk") and neutral.
 *
 * ```tsx
 * <StatusLozenge kind="health" value="atRisk" />
 * ```
 */
export function StatusLozenge({
  kind,
  value,
  label,
  tone,
}: StatusLozengeProps) {
  const status = describeStatus(kind, value);

  return (
    <span
      className={cn(
        "inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold whitespace-nowrap ring-1 ring-inset",
        tones[tone ?? status.tone],
      )}
    >
      {label ?? status.label}
    </span>
  );
}
