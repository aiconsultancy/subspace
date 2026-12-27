import type { Conversation } from "./conversation.ts";

export interface ChannelComposerProps {
  readonly conversation: Conversation;
}

/** The box under a channel's messages, or why the person cannot write there. */
export function ChannelComposer(_: ChannelComposerProps) {
  return null;
}
