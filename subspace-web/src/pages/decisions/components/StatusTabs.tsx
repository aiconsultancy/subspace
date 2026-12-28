import { cn } from "cn";

import type {
  DecisionCounts,
  DecisionStatus,
} from "@/integrations/decisions/types.ts";

export interface StatusTabsProps {
  /** The current tab; null is All. */
  readonly status: DecisionStatus | null;
  readonly counts: DecisionCounts | undefined;
  readonly onChange: (status: DecisionStatus | null) => void;
  /** Only the rarer statuses, for the filters a narrow page folds. */
  readonly folded?: boolean;
}

interface Tab {
  readonly status: DecisionStatus | null;
  readonly label: string;
  readonly count: keyof DecisionCounts;
}

const mainTabs: readonly Tab[] = [
  { status: null, label: "All", count: "total" },
  { status: "proposed", label: "Proposed", count: "proposed" },
  { status: "accepted", label: "Accepted", count: "accepted" },
  { status: "rejected", label: "Rejected", count: "rejected" },
];

const rarerTabs: readonly Tab[] = [
  { status: "withdrawn", label: "Withdrawn", count: "withdrawn" },
  { status: "superseded", label: "Superseded", count: "superseded" },
];

/**
 * The status tabs with their counts. Withdrawn and Superseded show when
 * there are any (or when they are the current tab). So that the tabs take one
 * line on a phone, a narrow page shows those two with the filters instead,
 * and here only when current.
 */
export function StatusTabs({
  status,
  counts,
  onChange,
  folded = false,
}: StatusTabsProps) {
  const rarer = rarerTabs.filter(
    (tab) => (counts?.[tab.count] ?? 0) > 0 || tab.status === status,
  );

  if (folded && rarer.length === 0) return null;

  const tabs = folded ? rarer : [...mainTabs, ...rarer];

  return (
    <fieldset
      className={cn(
        "flex min-w-0 flex-wrap gap-1",
        folded && "w-full @min-filters:hidden",
      )}
    >
      <legend className="sr-only">{folded ? "More statuses" : "Status"}</legend>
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
              "inline-flex h-7 items-center gap-1.5 rounded-full px-3 @max-filters:px-2 text-[13px] font-semibold focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid focus-visible:outline-ring",
              current
                ? "bg-primary/12 text-strong ring-1 ring-primary/45 ring-inset"
                : "text-muted-foreground hover:bg-accent hover:text-foreground",
              !folded &&
                !current &&
                rarerTabs.includes(tab) &&
                "@max-filters:hidden",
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
