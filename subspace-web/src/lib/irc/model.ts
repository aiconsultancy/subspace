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
}

/** Whether a line is something said, and not an event such as a join. */
export function isMessage({ kind }: ChatLine) {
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

/** The newest line held of a channel, so a new connection asks only for later ones. */
export interface Anchor {
  readonly id: string | null;
  readonly time: number;
}

/** How a send ended. `unconfirmed` may or may not have arrived. */
export type SendResult =
  | { readonly status: "refused"; readonly reason: string }
  | { readonly status: "sent" }
  | { readonly status: "unconfirmed" };

/** What happened in one channel. */
export type ChannelEvent = { readonly channel: string } & (
  | HistoryPage
  | {
      readonly type: "left";
      /** Why, when it was not our own choice. */
      readonly reason: string | null;
    }
  | { readonly type: "joined" }
  | { readonly type: "line"; readonly line: ChatLine }
  /** The nicks of everyone in the channel now. */
  | { readonly type: "members"; readonly nicks: readonly string[] }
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

/** A page of history, oldest line first. */
export interface HistoryPage {
  readonly type: "history";
  /**
   * `older` lines go before the held ones; `missed` lines came after the
   * newest held one, while we were away.
   */
  readonly place: "missed" | "older";
  readonly lines: readonly ChatLine[];
  /** The server had no more to give than this. */
  readonly complete: boolean;
}
