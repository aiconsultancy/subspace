import { DateText } from "@/components/patterns/DateText.tsx";
import { avatarHueOf, initialsOf } from "@/lib/format/names.ts";
import { RankPill } from "@/pages/channels/RankPill.tsx";

import type { CSSProperties } from "react";
import type { Sender } from "./sender.ts";

export interface MessageHeadingProps {
  readonly sender: Sender;
  /** When it was sent, in ISO form. */
  readonly time: string;
}

/** Who wrote a message, in the colour of their avatar, and when. */
export function MessageHeading({
  sender: { name, rank },
  time,
}: MessageHeadingProps) {
  const hue: CSSProperties = { "--avatar-h": avatarHueOf(initialsOf(name)) };

  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 leading-[1.35]">
      <span
        data-avatar=""
        style={hue}
        className="min-w-0 font-semibold wrap-anywhere text-(--avatar-text)"
      >
        {name}
      </span>
      {rank === null ? null : <RankPill rank={rank} />}
      <span className="font-mono text-xs text-muted-foreground">
        <DateText value={time} format="time" />
      </span>
    </p>
  );
}
