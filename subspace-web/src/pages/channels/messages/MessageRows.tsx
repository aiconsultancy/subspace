import { moveBetweenMessages } from "./message-keys.ts";
import { ChannelItem } from "./ChannelItem.tsx";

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
  const { virtualizer, items, height, stop, setFocused } = state;

  return (
    // The keys and the focus are those of the messages in the list.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <ol
      onKeyDown={moveBetweenMessages}
      onFocus={({ target }) => {
        const row = rows[Number(target.closest("li")?.dataset["index"])];

        // A preview that a row opens has the focus outside the list.
        if (row !== undefined) setFocused(row.key);
      }}
      className="relative"
      style={{ height }}
    >
      {items.map(({ index, key, start }) => {
        const row = rows[index];

        return row === undefined ? null : (
          <li
            key={key}
            ref={virtualizer.measureElement}
            data-index={index}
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
    </ol>
  );
}
