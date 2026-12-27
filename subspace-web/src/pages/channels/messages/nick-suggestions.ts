import { addressees } from "@/lib/irc/address.ts";
import { foldName } from "@/lib/irc/message.ts";

import type { Suggestion } from "@/components/patterns/comment-mentions/suggestions.tsx";
import type { Officer } from "@/pages/channels/channels.ts";

/** What is typed of a name so far. */
export interface NickQuery {
  readonly from: number;
  readonly text: string;
  /** Typed after an `@`, and not as the first word. */
  readonly mention: boolean;
}

const suggestedOfficers = 8;

/** The name being typed at the caret: after an `@`, or the first word. */
export function readNickQuery(text: string, caret: number): NickQuery | null {
  const before = text.slice(0, caret);
  const mention = /(?<=^|\s)@([^\s@]*)$/u.exec(before);

  if (mention !== null)
    return { from: mention.index, text: mention[1] ?? "", mention: true };

  return /^[^\s@]+$/u.test(before)
    ? { from: 0, text: before, mention: false }
    : null;
}

/** The officers of the fleet whose name or nick starts like this. */
export function suggestOfficers(
  officers: readonly Officer[],
  { text }: NickQuery,
): Suggestion[] {
  const typed = text.toLowerCase();

  return officers
    .filter(
      ({ available, name, nick }) =>
        available &&
        [name, nick].some((known) => known.toLowerCase().startsWith(typed)),
    )
    .slice(0, suggestedOfficers)
    .map(({ name, nick }) => ({ id: nick, displayName: name, detail: nick }));
}

/** What takes the place of a query once its officer is chosen. */
export const chosenNick = ({ mention }: NickQuery, nick: string) =>
  mention ? `@${nick} ` : `${nick}, `;

/** `text` for the officer with this nick, unless it is for them already. */
export function addressTo(nick: string, text: string) {
  if (addressees(text).includes(foldName(nick))) return text;

  // Before a mention, `nick,` would read as the end of a greeting.
  return text.trimStart().startsWith("@")
    ? `@${nick} ${text}`
    : `${nick}, ${text}`;
}
