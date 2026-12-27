import type { Conversation } from "./conversation.ts";

export interface DetailsPanelProps {
  readonly conversation: Conversation;
  readonly shown: "people" | "thread";
}

/** Beside a channel: one of its threads, or who is in it. */
export function DetailsPanel(_: DetailsPanelProps) {
  return null;
}
