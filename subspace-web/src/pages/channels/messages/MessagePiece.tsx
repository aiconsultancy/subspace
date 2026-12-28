import { RefText } from "@/components/content/RefText.tsx";

import { ChannelLink } from "./ChannelLink.tsx";
import { MessageLink } from "./MessageLink.tsx";

import type { FleetChannels } from "@/pages/channels/channels.ts";
import type { MessagePart } from "./message-parts.ts";

export interface MessagePieceProps {
  readonly fleet: FleetChannels;
  readonly part: MessagePart;
}

/** A piece of a message: text with the records it names, a link, or code. */
export function MessagePiece({ fleet, part }: MessagePieceProps) {
  switch (part.type) {
    case "channel": {
      return <ChannelLink fleet={fleet} name={part.text} />;
    }

    case "code": {
      return (
        <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-[0.9em]">
          {part.text}
        </code>
      );
    }

    case "link": {
      return <MessageLink address={part.text} />;
    }

    case "strong": {
      return (
        <strong className="font-semibold text-strong">
          {part.parts.map((inner) => (
            <MessagePiece key={inner.at} fleet={fleet} part={inner} />
          ))}
        </strong>
      );
    }

    case "text": {
      return <RefText text={part.text} />;
    }
  }
}
