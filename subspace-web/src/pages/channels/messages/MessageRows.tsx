import { ChannelItem } from "./ChannelItem.tsx";
import { RowList } from "./RowList.tsx";

import type { Conversation } from "./conversation.ts";
import type { ChannelRow } from "./channel-rows.ts";
import type { MessageRowsState } from "./use-message-rows.ts";

export interface MessageRowsProps {
  readonly conversation: Conversation;
  readonly rows: readonly ChannelRow[];
  readonly state: MessageRowsState;
}

/** The rows in view and some around them, each in its place. */
export function MessageRows({ conversation, rows, state }: MessageRowsProps) {
  const { measureRow, items, height, stop, setFocused } = state;

  return (
    <RowList rows={rows} onFocusRow={setFocused} height={height}>
      {items.map(({ index, key, start }) => {
        const row = rows[index];

        return row === undefined ? null : (
          <li
            key={key}
            ref={measureRow}
            data-index={index}
            data-row={row.key}
            className="absolute inset-x-1 md:inset-x-3"
            style={{ top: start }}
          >
            <ChannelItem
              conversation={conversation}
              row={row}
              isStop={index === stop}
            />
          </li>
        );
      })}
    </RowList>
  );
}
