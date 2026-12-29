import { cn } from "cn";

import type { Rank } from "./channels.ts";

const tones: Readonly<Record<Rank, string>> = {
  "Rear admiral": "text-primary",
  Captain: "text-tone-blue",
  Crew: "text-muted-foreground",
};

/** An officer's rank, beside their name. */
export function RankPill({ rank }: { readonly rank: Rank }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-full border border-line px-2 text-[11px] pointer-coarse:text-xs leading-[18px] font-semibold",
        tones[rank],
      )}
    >
      {rank}
    </span>
  );
}
