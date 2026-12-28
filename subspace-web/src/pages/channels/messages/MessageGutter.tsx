import { Avatar } from "@/components/patterns/Avatar.tsx";
import { DateText } from "@/components/patterns/DateText.tsx";

import type { Sender } from "./sender.ts";

export interface MessageGutterProps {
  readonly sender: Sender;
  /** When it was sent, in ISO form. */
  readonly time: string;
  readonly continues: boolean;
}

/** Left of a message: its author, or the time when the heading is not its own. */
export function MessageGutter({
  sender: { name, kind },
  time,
  continues,
}: MessageGutterProps) {
  return continues ? (
    <span className="w-8 shrink-0 text-center font-mono text-[10px] leading-[22px] text-muted-foreground opacity-0 group-focus-within/message:opacity-100 group-hover/message:opacity-100">
      <DateText value={time} format="time" />
    </span>
  ) : (
    <Avatar name={name} kind={kind} decorative className="size-8" />
  );
}
