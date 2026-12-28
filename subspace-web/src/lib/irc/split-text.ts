import { formatMessage } from "./message.ts";

import type { Tags } from "./message.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const byteLength = (text: string) => encoder.encode(text).length;

/** The longest line the server relays, with its line ending. */
const lineLimit = 512;
const longestHost = 63;

/** The bytes of text one message can carry once the server names its sender. */
function lineBudget(nick: string, target: string) {
  return (
    lineLimit -
    byteLength(`:${nick}!${nick}@ PRIVMSG ${target} :\r\n`) -
    longestHost
  );
}

/** Whether a UTF-8 byte continues a character that began before it. */
const isInsideCharacter = (byte: number) => byte >= 0x80 && byte < 0xc0;

/**
 * `text` in pieces of at most `limit` bytes, cut after the last space that
 * fits, else between two characters. The pieces join up to `text` again.
 */
export function splitText(text: string, limit: number) {
  const pieces: string[] = [];
  let rest = encoder.encode(text);

  while (rest.length > limit) {
    let cut = limit;

    while (cut > 0 && isInsideCharacter(rest[cut] ?? 0)) cut -= 1;

    const space = rest.subarray(0, cut).lastIndexOf(0x20);

    if (space > 0) cut = space + 1;

    pieces.push(decoder.decode(rest.subarray(0, cut)));
    rest = rest.subarray(cut);
  }

  return [...pieces, decoder.decode(rest)];
}

/** What the server allows in one `draft/multiline` message. */
export interface MultilineLimits {
  readonly maxBytes: number;
  readonly maxLines: number;
}

/** Reads the capability's value, such as `max-bytes=4096,max-lines=100`. */
export function multilineLimits(value: string): MultilineLimits {
  const limit = (name: string, otherwise: number) =>
    Number(new RegExp(`(?:^|,)${name}=(\\d+)`, "u").exec(value)?.[1]) ||
    otherwise;

  return {
    maxBytes: limit("max-bytes", 4096),
    maxLines: limit("max-lines", 100),
  };
}

export interface OutgoingText {
  readonly nick: string;
  readonly channel: string;
  readonly text: string;
  /** Names the message, for the server's answer to it. */
  readonly label: string;
  /** Other tags of the message as a whole, such as the one it replies to. */
  readonly tags: Tags;
  /** Null when the server takes one line at a time. */
  readonly multiline: MultilineLimits | null;
}

/**
 * The lines that send `text` as one message, whatever its length. Null when
 * the server cannot carry it as one: nothing may be sent in part.
 */
export function outgoingLines({
  nick,
  channel,
  text,
  label,
  tags,
  multiline,
}: OutgoingText): readonly string[] | null {
  const budget = lineBudget(nick, channel);
  const lines = text.split("\n").map((line) => splitText(line, budget));
  const count = lines.flat().length;
  const labelled = { label, ...tags };

  if (count === 1) return [formatMessage("PRIVMSG", [channel, text], labelled)];

  if (
    multiline === null ||
    count > multiline.maxLines ||
    byteLength(text) > multiline.maxBytes
  )
    return null;

  return [
    formatMessage("BATCH", [`+${label}`, "draft/multiline", channel], labelled),
    ...lines.flatMap((pieces) =>
      pieces.map((piece, index) =>
        formatMessage("PRIVMSG", [channel, piece], {
          batch: label,
          ...(index > 0 && { "draft/multiline-concat": "" }),
        }),
      ),
    ),
    formatMessage("BATCH", [`-${label}`]),
  ];
}
