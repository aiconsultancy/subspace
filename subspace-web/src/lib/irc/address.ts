/**
 * Whom a message is for. The rules are the desktop app's
 * (`thread_status/trust/address.rs`), and the shared conversations hold both
 * to them: a request's progress is believed only from those it addresses.
 */
import { foldName } from "./message.ts";
import { isNick, nickParts } from "./nicks.ts";

/** Colours and other formatting that IRC clients put in a text. */
const formatting =
  // oxlint-disable-next-line no-control-regex -- These codes are control characters.
  /\u0003(?:\d{1,2}(?:,\d{1,2})?)?|\u0004(?:[\da-f]{6}(?:,[\da-f]{6})?)?|[\u0002\u000F\u0011\u0016\u001D-\u001F]/giu;

export const plainText = (text: string) => text.replaceAll(formatting, "");

const words = (text: string) => text.split(/\s+/u).filter(Boolean);

/** The nick in `@nick`; null when `part` is no mention. */
function mentioned(part: string | undefined) {
  const nick = part?.startsWith("@") ? part.slice(1) : "";

  return isNick(nick) ? foldName(nick) : null;
}

/** The nicks of a leading list such as `@one @two` or `@one and @two`. */
function leadingMentions(text: string) {
  const nicks: string[] = [];
  let joined = false;

  for (const word of words(text)) {
    if (!joined && nicks.length > 0 && word.toLowerCase() === "and") {
      joined = true;
      continue;
    }

    const nick = mentioned(nickParts(word)[0]);

    if (nick === null) break;

    nicks.push(nick);
    joined = false;
  }

  return nicks;
}

/** The nick of a leading `nick:` or `nick,`. */
function leadingNick(text: string) {
  const [first = "", second = ""] = words(text);

  // The comma may just end a greeting, as in `Thanks, @nick`.
  const addressed =
    first.endsWith(":") || (first.endsWith(",") && !second.startsWith("@"));

  const nick = first.slice(0, -1);

  return addressed && isNick(nick) ? foldName(nick) : null;
}

/** Drops the opening by which a tool says for whom it writes. */
function withoutAttribution(text: string) {
  return text
    .trimStart()
    .replace(
      /^(?:\[on behalf of [^\]]*\]|On behalf of [^:\r\n]*[^:\s][^:\r\n]* \([^:\r\n]*[^:\s][^:\r\n]*\):)\s*/u,
      "",
    );
}

/** The folded nicks a channel message addresses, in the order it names them. */
export function addressees(text: string): readonly string[] {
  const body = withoutAttribution(plainText(text));
  const leading = leadingMentions(body);

  if (leading.length > 0) return [...new Set(leading)];

  const nick = leadingNick(body);

  if (nick !== null) return [nick];

  return [
    ...new Set(
      words(body)
        .filter((word) => !word.includes("://"))
        .flatMap((word) =>
          nickParts(word).flatMap((part) => mentioned(part) ?? []),
        ),
    ),
  ];
}
