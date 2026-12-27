import { Link } from "@tanstack/react-router";
import { cn } from "cn";

import { tabLabels } from "./channel-tabs.ts";

import type { ChannelTab } from "./channel-tabs.ts";

export interface ChannelTabsProps {
  readonly tabs: readonly ChannelTab[];
  readonly current: ChannelTab;
}

/** Links to the channel's views; each has its own address. */
export function ChannelTabs({ tabs, current }: ChannelTabsProps) {
  return (
    <nav
      aria-label="Channel views"
      className="flex shrink-0 flex-wrap gap-x-5 border-b border-line px-4 md:px-5"
    >
      {tabs.map((tab) => (
        <Link
          key={tab}
          to="."
          search={(previous) => ({ ...previous, tab })}
          aria-current={tab === current ? "page" : undefined}
          className={cn(
            "-mb-px inline-flex h-9 items-center border-b-2 whitespace-nowrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring max-md:h-11",
            tab === current
              ? "border-primary font-semibold text-strong"
              : "border-transparent text-muted-foreground hover:text-foreground",
          )}
        >
          {tabLabels[tab]}
        </Link>
      ))}
    </nav>
  );
}
