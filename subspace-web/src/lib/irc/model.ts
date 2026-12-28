/** What the chat session reports and the chat state holds. */

export type LineKind =
  | "action"
  | "join"
  | "kick"
  | "message"
  | "mode"
  | "nick"
  | "notice"
  | "part"
  | "quit"
  | "topic";

/** One line of a channel. */
export interface ChatLine {
  /** The server's ID for the message, which replies and reactions name. */
  readonly id: string | null;
  /** The ID of the message this one replies to. */
  readonly replyTo: string | null;
  /** The value of an agent's progress marker, not yet trusted; see `requests.ts`. */
  readonly progress: string | null;
  /** The result that may go with `progress`. */
  readonly result: string | null;
  /** The ID that this app gave the message when it sent it; null for others'. */
  readonly sentId: string | null;
  /** The server's time, in milliseconds. */
  readonly time: number;
  readonly kind: LineKind;
  readonly from: string | null;
  /** The sender's account, which only the server sets. */
  readonly account: string | null;
  /** A message's text, or what happened, such as `left (reason)`. */
  readonly text: string;
  readonly own: boolean;
  /** Names our nick as a whole word. */
  readonly mention: boolean;
  /** The folded nicks it asks something of; none when it is no request. */
  readonly asks: readonly string[];
  /** Asks something of us. */
  readonly addressed: boolean;
}

/** A line's ID, or what tells it apart in its channel without one. */
export const lineKey = ({ id, time, from, text }: ChatLine) =>
  id ?? `${time} ${from ?? ""} ${text}`;

/** Whether a line is something said, and not an event such as a join. */
export function isMessage({ kind }: Pick<ChatLine, "kind">) {
  return kind === "message" || kind === "notice" || kind === "action";
}

/** Someone added or removed a reaction. */
export interface ReactionChange {
  readonly messageId: string;
  readonly reaction: string;
  readonly added: boolean;
  readonly nick: string;
  readonly account: string | null;
  readonly own: boolean;
  readonly time: number;
  /** False when it came from the server's history. */
  readonly live: boolean;
}

/** A message in the server's history, before or after which more is asked for. */
export interface Anchor {
  readonly id: string | null;
  readonly time: number;
}

/** Someone in a channel. */
export interface Person {
  readonly nick: string;
  /** The server says that they are away. */
  readonly away: boolean;
}

/** What goes with a message that is sent. */
export interface SendDetails {
  /** The ID of the message it replies to. */
  readonly replyTo?: string | null;
  /** By which to know the message again when the server tells of it. */
  readonly sentId?: string;
}

/** How a send ended. `unconfirmed` may or may not have arrived. */
export type SendResult =
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "sent" }
  | { readonly status: "unconfirmed" };

/** What happened in one channel. */
export type ChannelEvent = { readonly channel: string } & (
  | HistoryPage
  | { readonly type: "historyFailed" }
  | {
      readonly type: "left";
      readonly reason: string;
    }
  | { readonly type: "joined" }
  | { readonly type: "line"; readonly line: ChatLine }
  /** Everyone in the channel now. */
  | { readonly type: "members"; readonly people: readonly Person[] }
  | { readonly type: "reaction"; readonly change: ReactionChange }
  | { readonly type: "readMarker"; readonly time: number }
  | { readonly type: "topic"; readonly topic: string }
  | {
      readonly type: "typing";
      readonly nick: string;
      readonly state: TypingState;
    }
);

export type SessionEvent =
  | ChannelEvent
  /** The server will not have us; the connection is of no more use. */
  | { readonly type: "refused"; readonly reason: string }
  | { readonly type: "welcome" };

export type TypingState = "active" | "done" | "paused";

/** Which page of history to ask for. */
export type WantedPage =
  /** The one that reaches up to now, from after what we held if anything. */
  | { readonly place: "latest"; readonly after: Anchor | null }
  | { readonly place: "older"; readonly before: Anchor };

/** A page of history, oldest line first. */
export interface HistoryPage {
  readonly type: "history";
  /** The page that was asked for. */
  readonly wanted: WantedPage;
  readonly lines: readonly ChatLine[];
  /**
   * The first thing on the page, which can also be one that makes no line;
   * null when the server had no more to give than this page.
   */
  readonly before: Anchor | null;
}
