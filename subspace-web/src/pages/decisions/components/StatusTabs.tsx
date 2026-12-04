import { cn } from "cn";

import type {
  DecisionCounts,
  DecisionStatus,
} from "@/integrations/decisions/types.ts";

export interface StatusTabsProps {
  /** The current tab; null is All. */
  readonly status: DecisionStatus | null;
  readonly counts: DecisionCounts | undefined;
  readonly lifecycle: boolean;
  readonly onChange: (status: DecisionStatus | null) => void;
}

interface Tab {
  readonly status: DecisionStatus | null;
  readonly label: string;
  readonly count: keyof DecisionCounts;
}

const fixedTabs: readonly Tab[] = [
  { status: null, label: "All", count: "total" },
  { status: "proposed", label: "Proposed", count: "proposed" },
  { status: "accepted", label: "Accepted", count: "accepted" },
  { status: "rejected", label: "Rejected", count: "rejected" },
];

/**
 * The status tabs with their counts. Withdrawn shows with the lifecycle
 * when there are any (or it is the current tab); Superseded when there are
 * any (or it is current).
 */
export function StatusTabs({
  status,
  counts,
  lifecycle,
  onChange,
}: StatusTabsProps) {
  const withdrawn =
    lifecycle && ((counts?.withdrawn ?? 0) > 0 || status === "withdrawn");

  const superseded = (counts?.superseded ?? 0) > 0 || status === "superseded";

  const tabs: Tab[] = [...fixedTabs];

  if (withdrawn)
    tabs.push({ status: "withdrawn", label: "Withdrawn", count: "withdrawn" });

  if (superseded)
    tabs.push({
      status: "superseded",
      label: "Superseded",
      count: "superseded",
    });

  return (
    <fieldset className="flex min-w-0 flex-wrap gap-1">
      <legend className="sr-only">Status</legend>
      {tabs.map((tab) => {
        const current = tab.status === status;

        return (
          <button
            key={tab.label}
            type="button"
            aria-pressed={current}
            onClick={() => {
              onChange(tab.status);
            }}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring",
              current
                ? "bg-primary/12 text-strong ring-1 ring-primary/45 ring-inset"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
            )}
          >
            {tab.label}
            {counts === undefined ? null : " "}
            {counts === undefined ? null : (
              <span
                className={cn(
                  "font-normal tabular-nums",
                  current ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {counts[tab.count]}
              </span>
            )}
          </button>
        );
      })}
    </fieldset>
  );
}
