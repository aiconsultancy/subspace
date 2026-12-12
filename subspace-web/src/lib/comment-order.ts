/**
 * The order of an issue's comment threads: newest first, with the comment
 * box above them, or oldest first, with the box below. The choice is kept
 * in this browser's `localStorage`, one key for every comments section.
 */
import { readStored, writeStored } from "./storage.ts";

export type CommentOrder = "newest" | "oldest";

/** Where the choice is kept. */
export const commentOrderKey = "subspace.comments.order";

/** An order from an untyped value, else undefined. */
export function readCommentOrder(value: unknown): CommentOrder | undefined {
  return value === "newest" || value === "oldest" ? value : undefined;
}

/** The order this browser chose; newest when none, unreadable or unknown. */
export function storedCommentOrder(): CommentOrder {
  return readCommentOrder(readStored("local", commentOrderKey)) ?? "newest";
}

/** Keeps the choice; false when storage refused it (it then lasts for the page). */
export function storeCommentOrder(order: CommentOrder) {
  return writeStored("local", commentOrderKey, order);
}
