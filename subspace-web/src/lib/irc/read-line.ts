import { addressees } from "./address.ts";
import { senderNick } from "./message.ts";
import { foldName } from "./names.ts";
import { isMessage } from "./model.ts";
import { nickPattern } from "./nicks.ts";

import type { IrcMessage } from "./message.ts";
import type { ChatLine, LineKind, ReactionChange } from "./model.ts";

/** Who we are on a connection. */
export interface Identity {
  readonly nick: string;
  readonly account: string;
}

/** The tags by which an agent's gateway marks progress on a request. */
export const progressTag = "+stargate/progress";
const resultTag = "+stargate/result";

/** A longer value is no marker. */
const longestMarker = 64;

/**
 * This app's own tag, which names a message as it was sent. The server keeps
 * it with the message, so that a send that was never answered can be found.
 */
export const sentTag = "+subspace/sent";

/** The tag that names the message a line replies to, or a reaction is on. */
export const replyTag = "+draft/reply";
export const reactTag = "+draft/react";
export const unreactTag = "+draft/unreact";

const withReason = (text: string, reason: string | undefined) =>
  reason ? `${text} (${reason})` : text;

/** The control character around a request from one client to another. */
const enclosing = "\u0001";
const actionOpening = `${enclosing}ACTION `;

/** The text of a `/me` message; undefined for any other. */
function actionText(text: string) {
  return text.startsWith(actionOpening)
    ? text.slice(actionOpening.length).replaceAll(enclosing, "")
    : undefined;
}

/** What a message says or reports; null for one that makes no line. */
function describe({
  command,
  params,
}: IrcMessage): readonly [LineKind, string] | null {
  const [, second = "", third] = params;

  switch (command) {
    case "PRIVMSG":
    case "NOTICE": {
      const text = params.at(-1) ?? "";
      const action = actionText(text);

      if (action !== undefined && command === "PRIVMSG")
        return ["action", action];

      // Other client-to-client requests are not for people to read.
      if (text.startsWith(enclosing)) return null;

      return [command === "NOTICE" ? "notice" : "message", text];
    }

    case "JOIN": {
      return ["join", "joined"];
    }

    case "PART": {
      return ["part", withReason("left", second)];
    }

    case "QUIT": {
      return ["quit", withReason("quit", params[0])];
    }

    case "KICK": {
      return ["kick", withReason(`kicked ${second}`, third)];
    }

    case "NICK": {
      return ["nick", `is now known as ${params[0] ?? ""}`];
    }

    case "TOPIC": {
      return ["topic", `changed the topic to: ${second}`];
    }

    case "MODE": {
      return ["mode", `sets mode ${params.slice(1).join(" ")}`];
    }

    default: {
      return null;
    }
  }
}

/** The server's time of a message, or the time it arrived. */
export function messageTime({ tags }: IrcMessage, now: number) {
  const time = Date.parse(tags.get("time") ?? "");

  return Number.isNaN(time) ? now : time;
}

/** Whether the server says a message is from our account. */
export function isOwn(message: IrcMessage, me: Identity) {
  const account = message.tags.get("account");

  return account === undefined
    ? foldName(senderNick(message) ?? "") === foldName(me.nick)
    : foldName(account) === foldName(me.account);
}

const nonEmpty = (value = "") => (value === "" ? null : value);

/** The folded nicks a line asks something of; a notice asks nothing. */
function askedOf(
  kind: LineKind,
  text: string,
  ...sender: readonly (string | null)[]
) {
  const own = new Set(sender.map((name) => foldName(name ?? "")));

  return kind === "message" || kind === "action"
    ? addressees(text).filter((nick) => !own.has(nick))
    : [];
}

/** The line a message makes; null when it makes none. */
export function readLine(
  message: IrcMessage,
  me: Identity,
  now: number,
): ChatLine | null {
  const described = describe(message);

  if (described === null) return null;

  const [kind, text] = described;
  const { tags } = message;
  const said = isMessage({ kind });
  const own = isOwn(message, me);
  const from = senderNick(message);
  const account = tags.get("account") ?? null;
  const asks = askedOf(kind, text, from, account);

  const marker = (tag: string) => {
    const value = said ? tags.get(tag) : undefined;

    return value !== undefined && value.length <= longestMarker ? value : null;
  };

  return {
    id: tags.get("msgid") ?? null,
    replyTo: said ? nonEmpty(tags.get(replyTag)) : null,
    progress: marker(progressTag),
    result: marker(resultTag),
    // Only the server's word that it is ours makes it more than a claim.
    sentId: own ? marker(sentTag) : null,
    time: messageTime(message, now),
    kind,
    from,
    account,
    text,
    own,
    mention: said && !own && nickPattern(me.nick).test(text),
    asks,
    addressed: !own && asks.includes(foldName(me.nick)),
  };
}

/** The reaction a `TAGMSG` adds or takes back; null when it holds none. */
export function readReaction(
  message: IrcMessage,
  me: Identity,
  { now, live }: { readonly now: number; readonly live: boolean },
): ReactionChange | null {
  const added = message.tags.get(reactTag);
  const removed = message.tags.get(unreactTag);
  const messageId = message.tags.get(replyTag) ?? message.tags.get("+reply");
  const reaction = added ?? removed;
  const nick = senderNick(message);

  if (
    reaction === undefined ||
    (added !== undefined && removed !== undefined) ||
    !isReaction(reaction) ||
    !messageId ||
    nick === null
  )
    return null;

  return {
    messageId,
    reaction,
    added: added !== undefined,
    nick,
    account: message.tags.get("account") ?? null,
    own: isOwn(message, me),
    time: messageTime(message, now),
    live,
  };
}

/** Whether a text is short enough, and plain enough, to be a reaction. */
export const isReaction = (text: string) =>
  text.trim() === text && /^\P{Cc}{1,32}$/u.test(text);
