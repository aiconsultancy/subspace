import { flushSync } from "react-dom";

import { findMessage } from "./find-message.ts";

import type { FocusEvent, KeyboardEvent, ReactNode } from "react";

const steps: ReadonlyMap<string, number> = new Map([
  ["ArrowDown", 1],
  ["ArrowUp", -1],
]);

/** The key of the row with the focus; undefined for a preview that a row opened. */
const rowKeyOf = ({ target }: FocusEvent | KeyboardEvent) =>
  target instanceof Element ? target.closest("li")?.dataset["row"] : undefined;

export interface RowListProps {
  /** Every row, also those that are not drawn. */
  readonly rows: readonly { readonly key: string; readonly type: string }[];
  /** Notes the row that has the focus, which then has to be drawn. */
  readonly onFocusRow: (key: string) => void;
  /** In pixels, for a list that draws only some of its rows. */
  readonly height?: number;
  /** An `li` for each row drawn, with the row's key as `data-row`. */
  readonly children: ReactNode;
}

/** Messages and what stands between them. The arrow keys go from one message to the next. */
export function RowList({ rows, onFocusRow, height, children }: RowListProps) {
  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const { currentTarget, target, key, altKey, ctrlKey, metaKey } = event;
    const step = steps.get(key);

    if (
      step === undefined ||
      altKey ||
      ctrlKey ||
      metaKey ||
      !(target instanceof Element && target.matches("article"))
    )
      return;

    const messages = rows.filter(({ type }) => type === "message");
    const from = rowKeyOf(event);
    const at = messages.findIndex((message) => message.key === from);

    if (at === -1) return;

    event.preventDefault();

    const next = messages[at + step];

    if (next === undefined) return;

    // The row is not drawn yet when the reader has scrolled far from it.
    flushSync(() => {
      onFocusRow(next.key);
    });
    findMessage(currentTarget, next.key)?.focus();
  };

  return (
    // The keys and the focus are those of the messages in the list.
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <ol
      onKeyDown={onKeyDown}
      onFocus={(event) => {
        const key = rowKeyOf(event);

        if (key !== undefined) onFocusRow(key);
      }}
      className="relative"
      style={{ height }}
    >
      {children}
    </ol>
  );
}
