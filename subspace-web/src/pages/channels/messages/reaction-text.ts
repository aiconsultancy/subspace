import { readableText } from "./readable-text.ts";

/** What `Reactions` shows of a reaction; empty when there is nothing to see. */
export const reactionText = (reaction: string) =>
  readableText(reaction).replaceAll(/\s+/gu, " ").trim();

/**
 * Whether officers take a reaction as an order to stop: a raised hand or a
 * stop sign, in any skin tone.
 */
export const isStopSignal = (reaction: string) =>
  /^[\u{270B}\u{1F6D1}]$/u.test(
    reaction.replaceAll(/\uFE0F|\p{Emoji_Modifier}/gu, ""),
  );
