import { DateText } from "@/components/patterns/DateText.tsx";

import { nameList } from "./name-list.ts";
import { readableText } from "./readable-text.ts";
import { readSender } from "./sender.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Officer } from "@/pages/channels/channels.ts";

export interface EventLineProps {
  readonly officers: readonly Officer[];
  /** One event, or people who came and went one after the other. */
  readonly lines: readonly ChatLine[];
}

/** What happened in the channel, such as `Rowan and Moss joined`. */
export function EventLine({ officers, lines }: EventLineProps) {
  const byEvent = Map.groupBy(lines, ({ text }) => text);

  const events = [...byEvent].map(([event, people]) => {
    const names = people.map((line) => readSender(officers, line).name);

    return `${nameList(names)} ${readableText(event)}`;
  });

  return (
    <p className="flex gap-2.5 px-2 py-[3px] text-[13px] text-muted-foreground">
      <span className="w-8 shrink-0 pt-0.5 text-center font-mono text-[10px]">
        <DateText
          value={new Date(lines[0]?.time ?? 0).toISOString()}
          format="time"
        />
      </span>
      <span className="min-w-0 wrap-anywhere">{events.join(" · ")}</span>
    </p>
  );
}
