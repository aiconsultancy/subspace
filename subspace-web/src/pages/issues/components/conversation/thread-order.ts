/**
 * The order of the Activity panel's comment threads, newest first at
 * first, and the browser's saved choice of it (`src/lib/comment-order.ts`).
 * Replies stay oldest first in either order, so a thread reads as a
 * conversation.
 */
import { useState } from "react";

import { storeCommentOrder, storedCommentOrder } from "@/lib/comment-order.ts";

import type { Thread } from "@/integrations/issues/api.ts";
import type { CommentOrder } from "@/lib/comment-order.ts";

export type { CommentOrder } from "@/lib/comment-order.ts";

export const commentOrders: readonly {
  readonly id: CommentOrder;
  readonly label: string;
}[] = [
  { id: "newest", label: "Newest first" },
  { id: "oldest", label: "Oldest first" },
];

/**
 * The threads in `order`. They arrive oldest first by their root comment
 * (`fetchThreads`), so newest first is the same list reversed.
 */
export function orderThreads(
  threads: readonly Thread[],
  order: CommentOrder,
): readonly Thread[] {
  return order === "oldest" ? threads : threads.toReversed();
}

/**
 * The order the threads are shown in: the browser's saved choice, else
 * newest first. Choosing saves it; when storage refuses, the choice lasts
 * for the page.
 */
export function useThreadOrder() {
  const [order, setOrder] = useState(storedCommentOrder);

  return {
    order,
    handleOrderChange: (next: CommentOrder) => {
      setOrder(next);
      storeCommentOrder(next);
    },
  };
}
