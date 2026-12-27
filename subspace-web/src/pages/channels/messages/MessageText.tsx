import { useMemo } from "react";

import { LinkTabIndexContext } from "@/components/content/link-tab-index.ts";

import { readMessage } from "./message-parts.ts";
import { MessagePiece } from "./MessagePiece.tsx";

import type { FleetChannels } from "@/pages/channels/channels.ts";

export interface MessageTextProps {
  readonly fleet: FleetChannels;
  /** The message as it was sent. */
  readonly text: string;
  /** The message's own, as its links follow it in the order of Tab. */
  readonly tabIndex: -1 | 0;
}

/** What a message says. Long lines of code wrap, so nothing scrolls sideways. */
export function MessageText({ fleet, text, tabIndex }: MessageTextProps) {
  const blocks = useMemo(() => readMessage(text), [text]);

  return (
    <LinkTabIndexContext value={tabIndex}>
      {blocks.map((block) =>
        block.type === "code" ? (
          <pre
            key={block.at}
            className="my-1 rounded-md border border-line bg-muted px-3 py-2 font-mono text-mono wrap-anywhere whitespace-pre-wrap"
          >
            {block.text}
          </pre>
        ) : (
          <p
            key={block.at}
            className="leading-[1.6] wrap-anywhere whitespace-pre-wrap"
          >
            {block.parts.map((part) => (
              <MessagePiece key={part.at} fleet={fleet} part={part} />
            ))}
          </p>
        ),
      )}
    </LinkTabIndexContext>
  );
}
