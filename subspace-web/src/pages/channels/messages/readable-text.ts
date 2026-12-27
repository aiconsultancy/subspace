import { plainText } from "@/lib/irc/address.ts";

/**
 * Control characters, those that turn the direction of the text around them,
 * and those that show nothing. New lines and tabs stay.
 */
const unseen =
  // oxlint-disable-next-line no-control-regex -- These are the characters to drop.
  /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu;

/** A joiner that holds no emoji together. */
const looseJoiner =
  /(?<![\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F])\u200D/gu;

/** What people read of a text from IRC, so that it cannot look like another. */
export const readableText = (text: string) =>
  plainText(text).replaceAll(unseen, "").replaceAll(looseJoiner, "");
