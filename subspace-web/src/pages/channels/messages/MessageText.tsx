import { useMemo } from "react";

import { readMessage } from "./message-parts.ts";
import { MessagePiece } from "./MessagePiece.tsx";

import type { FleetChannels } from "@/pages/channels/channels.ts";

export interface MessageTextProps {
  readonly fleet: FleetChannels;
  /** The message as it was sent. */
  readonly text: string;
}

/** What a message says. Only a block of code scrolls, inside itself. */
export function MessageText({ fleet, text }: MessageTextProps) {
  const blocks = useMemo(() => readMessage(text), [text]);

  return blocks.map((block) =>
    block.type === "code" ? (
      <pre
        key={block.at}
        // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- Name the scroll area without adding a landmark for each.
        role="group"
        aria-label="Code"
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- Let keyboard users scroll long lines.
        tabIndex={0}
        data-scrolls=""
        className="my-1 overflow-x-auto rounded-md border border-line bg-muted px-3 py-2 font-mono text-mono focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid focus-visible:outline-ring"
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
  );
}
