import { DayLine } from "./DayLine.tsx";
import { EarlierReplies } from "./EarlierReplies.tsx";
import { EventLine } from "./EventLine.tsx";
import { MessageRow } from "./MessageRow.tsx";
import { RowDivider } from "./RowDivider.tsx";

import type { Conversation } from "./conversation.ts";
import type { ChannelRow } from "./channel-rows.ts";

export interface ChannelItemProps {
  readonly conversation: Conversation;
  readonly row: ChannelRow;
  /** Whether Tab stops at this message. */
  readonly isStop: boolean;
  readonly selected: boolean;
  readonly openReplies: (() => void) | undefined;
}

/** One row of a channel's messages. */
export function ChannelItem({
  conversation,
  row,
  isStop,
  selected,
  openReplies,
}: ChannelItemProps) {
  switch (row.type) {
    case "day": {
      return <DayLine time={row.time} />;
    }

    case "earlier": {
      return <EarlierReplies root={row.root} replies={row.replies} />;
    }

    case "events": {
      return (
        <EventLine officers={conversation.fleet.officers} lines={row.lines} />
      );
    }

    case "message": {
      return (
        <MessageRow
          conversation={conversation}
          line={row.line}
          continues={row.continues}
          tabIndex={isStop ? 0 : -1}
          selected={selected}
          openReplies={openReplies}
        />
      );
    }

    case "unread": {
      return <RowDivider tone="primary">New messages</RowDivider>;
    }
  }
}
