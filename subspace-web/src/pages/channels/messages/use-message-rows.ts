import {
  defaultRangeExtractor,
  measureElement,
  observeElementOffset,
  observeElementRect,
  useVirtualizer,
} from "@tanstack/react-virtual";
import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";

import type { Virtualizer } from "@tanstack/react-virtual";
import type { RefObject } from "react";
import type { ChannelRow } from "./channel-rows.ts";

/** Room above the first row for `ListHead`. */
export const headHeight = 76;

/** Heights to go by until a row has been drawn. */
const heights: Readonly<Record<ChannelRow["type"], number>> = {
  day: 32,
  earlier: 26,
  events: 26,
  message: 60,
  unread: 32,
};

/** This close to its end, the list is at the newest message. */
const endPx = 48;

type RowVirtualizer = Virtualizer<HTMLElement, HTMLLIElement>;

/** The height of a row; a list that is hidden has none, and keeps those it had. */
function measureRow(
  row: HTMLLIElement,
  entry: ResizeObserverEntry | undefined,
  virtualizer: RowVirtualizer,
) {
  const height = measureElement(row, entry, virtualizer);
  const { getItemKey, estimateSize } = virtualizer.options;
  const index = virtualizer.indexFromElement(row);

  return height > 0
    ? height
    : (virtualizer.itemSizeCache.get(getItemKey(index)) ?? estimateSize(index));
}

/**
 * Draws only the rows around those in view. The list opens at the newest
 * message and stays there while more arrive; a reader who has scrolled up
 * keeps the row they are at.
 */
export function useMessageRows(
  list: RefObject<HTMLElement | null>,
  rows: readonly ChannelRow[],
) {
  /** The row that has the focus, or had it last. It is always drawn. */
  const [focused, setFocused] = useState<string | null>(null);
  const focusedIndex = rows.findIndex(({ key }) => key === focused);
  const [atNewest, setAtNewest] = useState(true);
  /** The same, for when the list changes size and nothing is rendered. */
  const staysAtNewest = useRef(true);
  const id = useId();

  /** Reads from the list itself where it is, however it came there. */
  const checkPlace = useCallback(() => {
    const { clientHeight, scrollHeight, scrollTop } =
      list.current ?? document.body;

    if (clientHeight === 0) return;

    staysAtNewest.current = scrollHeight - clientHeight - scrollTop <= endPx;
    setAtNewest(staysAtNewest.current);
  }, [list]);

  const getItemKey = useCallback(
    (index: number) => rows[index]?.key ?? index,
    [rows],
  );

  // @tanstack/react-virtual returns imperative accessors that React Compiler cannot memoise.
  // oxlint-disable-next-line react/incompatible-library
  const virtualizer: RowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => list.current,
    getItemKey,
    estimateSize: (index) => heights[rows[index]?.type ?? "message"],
    measureElement: measureRow,
    initialRect: { width: 640, height: 800 },
    initialOffset: (instance) => instance.getTotalSize(),
    paddingStart: headHeight,
    paddingEnd: 8,
    overscan: 30,
    anchorTo: "end",
    rangeExtractor: (range) => {
      const drawn = defaultRangeExtractor(range);

      return focusedIndex === -1 || drawn.includes(focusedIndex)
        ? drawn
        : [...drawn, focusedIndex].toSorted((a, b) => a - b);
    },
    observeElementRect: (instance, report) =>
      observeElementRect(instance, (rect) => {
        report(rect);

        // The box below grows, or a panel opens or closes.
        if (staysAtNewest.current) instance.scrollToEnd();
      }),
    observeElementOffset: (instance, report) =>
      observeElementOffset(instance, (offset, isScrolling) => {
        report(offset, isScrolling);
        checkPlace();
      }),
  });

  const height = virtualizer.getTotalSize();

  useLayoutEffect(() => {
    // Else the router gives this list the place of the channel before it.
    if (list.current !== null) list.current.dataset["scrollRestorationId"] = id;
  }, [id, list]);

  // More messages come, or a row proves higher than expected. A browser says
  // nothing of scrolling in a hidden tab, so this does not wait for that.
  useLayoutEffect(() => {
    if (staysAtNewest.current) virtualizer.scrollToEnd();
  }, [height, virtualizer]);

  // The list is known to be there at once, before the browser tells of it.
  const toEnd = useCallback(() => {
    virtualizer.scrollToEnd();
    checkPlace();
  }, [virtualizer, checkPlace]);

  const toRow = useCallback(
    (index: number) => {
      virtualizer.scrollToIndex(index, { align: "center" });
      checkPlace();
    },
    [virtualizer, checkPlace],
  );

  // Works out the range too, which is out of date until then.
  const items = virtualizer.getVirtualItems();
  const { startIndex = 0, endIndex = -1 } = virtualizer.range ?? {};

  /** The message at which Tab stops: the focused one, else the last in view. */
  const stop =
    rows[focusedIndex]?.type === "message"
      ? focusedIndex
      : rows.findLastIndex(
          ({ type }, index) => type === "message" && index <= endIndex,
        );

  return {
    measureRow: virtualizer.measureElement,
    toEnd,
    toRow,
    items,
    height,
    firstInView: startIndex,
    focusedIndex,
    setFocused,
    stop,
    atNewest,
  };
}

export type MessageRowsState = ReturnType<typeof useMessageRows>;
