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

const tones: Readonly<Record<Tone, string>> = {
  neutral: "bg-muted text-foreground ring-line",
  info: "bg-info/12 text-info ring-info/35",
  success: "bg-success/12 text-success ring-success/35",
  warning: "bg-warning/12 text-warning ring-warning/35",
  error: "bg-danger/12 text-danger ring-danger/35",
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
