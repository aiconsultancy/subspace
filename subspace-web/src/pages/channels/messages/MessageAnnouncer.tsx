import { useState } from "react";

import { readableText } from "./readable-text.ts";
import { readSender } from "./sender.ts";
import { messagesSince } from "./channel-rows.ts";

import type { ChatLine } from "@/lib/irc/model.ts";
import type { Officer } from "@/pages/channels/channels.ts";

/** More messages than this at once are only counted. */
const most = 3;

function describe(officers: readonly Officer[], lines: readonly ChatLine[]) {
  return lines.length > most
    ? `${lines.length} new messages`
    : lines
        .map(
          (line) =>
            `${readSender(officers, line).name}: ${readableText(line.text)}`,
        )
        .join("\n");
}

export interface MessageAnnouncerProps {
  readonly officers: readonly Officer[];
  /** The messages shown, the newest one last. */
  readonly messages: readonly ChatLine[];
}

/**
 * Tells a screen reader what others say while a channel or a thread is open.
 * The messages are no live region themselves, or older ones would be read out
 * as they load.
 */
export function MessageAnnouncer({
  officers,
  messages,
}: MessageAnnouncerProps) {
  const newest = messages.at(-1)?.time;

  // Before the first messages have loaded, only what comes from now on is new.
  const [told, setTold] = useState(() => ({
    until: newest ?? Date.now(),
    text: "",
  }));

  if (newest !== undefined && newest > told.until)
    setTold({
      until: newest,
      text: describe(officers, messagesSince(messages, told.until)),
    });

  return (
    <output className="sr-only">
      {/* A new element, so that the same words twice are heard twice. */}
      <span key={told.until}>{told.text}</span>
    </output>
  );
}
