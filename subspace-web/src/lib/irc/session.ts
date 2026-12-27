import { Batches, isBatch, joinMultiline } from "./batches.ts";
import {
  foldName,
  formatMessage,
  parseMessage,
  senderNick,
} from "./message.ts";
import {
  isOwn,
  messageTime,
  reactTag,
  readLine,
  readReaction,
  replyTag,
  unreactTag,
} from "./read-line.ts";
import { SignIn } from "./sign-in.ts";
import { multilineLimits, outgoingLines } from "./split-text.ts";

import type { Batch } from "./batches.ts";
import type { IrcMessage } from "./message.ts";
import type {
  Anchor,
  ChatLine,
  HistoryPage,
  ReactionChange,
  SendResult,
  SessionEvent,
  TypingState,
} from "./model.ts";
import type { Identity } from "./read-line.ts";
import type { Credential } from "./sign-in.ts";

export interface SessionOptions {
  readonly credential: Credential;
  /** The channels to be in; everything about others is ignored. */
  readonly channels: readonly string[];
  /** What is already held of each channel, by folded name. */
  readonly anchors: ReadonlyMap<string, Anchor>;
  readonly send: (line: string) => void;
  readonly emit: (event: SessionEvent) => void;
  readonly now?: () => number;
}

interface HistoryRequest {
  readonly place: HistoryPage["place"];
  readonly limit: number;
}

/** A page of history, and the most lines asked for after an absence. */
const pageLines = 100;
const missedLines = 500;

/** `JOIN` names several channels at once, within one line. */
const joinLength = 400;

const time = (milliseconds: number) =>
  `timestamp=${new Date(milliseconds).toISOString()}`;

/** Replies to a `JOIN` that say the channel stays closed to us. */
const refusedJoins = new Set(["403", "405", "471", "473", "474", "475", "477"]);

/**
 * One connection's conversation with the IRC server, without the
 * connection: lines go in through `receive`, lines to send and events come
 * out through the options. It ends with its connection; `ChatClient` starts
 * another one.
 */
export class IrcSession {
  /** Without the password, which only the sign-in holds, and only once. */
  private readonly options: Omit<SessionOptions, "credential">;
  private readonly signIn: SignIn;
  private readonly batches = new Batches();
  /** Our channels by folded name, spelt as the fleet's directory has them. */
  private readonly channels = new Map<string, string>();
  private readonly members = new Map<string, Map<string, string>>();
  /** Names still arriving, until the server ends the list. */
  private readonly names = new Map<string, Map<string, string>>();
  private readonly history = new Map<string, HistoryRequest[]>();
  private readonly sends = new Map<string, (result: SendResult) => void>();
  private me: Identity;
  private stage: "ended" | "registered" | "signedIn" | "signingIn" =
    "signingIn";
  private historyLimit = Infinity;
  private references = 0;

  public constructor({ credential, ...options }: SessionOptions) {
    this.options = options;
    this.signIn = new SignIn(credential, options.send);
    this.me = { nick: credential.account, account: credential.account };

    for (const channel of options.channels)
      this.channels.set(foldName(channel), channel);
  }

  public start() {
    this.signIn.start();
  }

  public receive(line: string) {
    const message = parseMessage(line);

    if (message === null || this.stage === "ended") return;

    if (message.command === "PING")
      this.options.send(formatMessage("PONG", message.params.slice(-1)));
    else if (this.stage === "registered") this.take(message);
    else this.register(message);
  }

  /** The connection is gone, or about to go: nothing more is answered. */
  public end() {
    this.stage = "ended";

    for (const settle of this.sends.values()) settle({ status: "unconfirmed" });

    this.sends.clear();
  }

  public join(channels: readonly string[]) {
    for (const channel of channels)
      this.channels.set(foldName(channel), channel);

    if (this.stage !== "registered") return;

    let names: string[] = [];

    for (const channel of channels) {
      if ([...names, channel].join(",").length > joinLength) {
        this.options.send(formatMessage("JOIN", [names.join(",")]));
        names = [];
      }

      names.push(channel);
    }

    if (names.length > 0)
      this.options.send(formatMessage("JOIN", [names.join(",")]));
  }

  /** Sends `text` as one message, and tells how that ended. */
  public async send(
    channel: string,
    text: string,
    replyTo: string | null,
  ): Promise<SendResult> {
    if (this.stage !== "registered")
      return { status: "refused", reason: "Not connected." };

    const multiline = this.signIn.capabilities.get("draft/multiline");

    this.references += 1;

    const label = `web-${this.references}`;

    const lines = outgoingLines({
      nick: this.me.nick,
      channel,
      text,
      tags: { label, ...(replyTo !== null && { [replyTag]: replyTo }) },
      multiline: multiline === undefined ? null : multilineLimits(multiline),
      reference: label,
    });

    if (lines === null)
      return { status: "refused", reason: "The message is too long." };

    const { promise, resolve } = Promise.withResolvers<SendResult>();

    this.sends.set(label, resolve);

    for (const line of lines) this.options.send(line);

    return promise;
  }

  public react(
    channel: string,
    messageId: string,
    reaction: string,
    add: boolean,
  ) {
    this.tag(channel, {
      [add ? reactTag : unreactTag]: reaction,
      [replyTag]: messageId,
    });
  }

  public setTyping(channel: string, state: TypingState) {
    this.tag(channel, { "+typing": state });
  }

  public markRead(channel: string, until: number) {
    if (
      this.stage === "registered" &&
      this.signIn.capabilities.has("draft/read-marker")
    )
      this.options.send(formatMessage("MARKREAD", [channel, time(until)]));
  }

  /** Asks for a page before `before`; false when that is not possible now. */
  public loadOlder(channel: string, before: number) {
    if (this.stage !== "registered") return false;

    this.requestHistory(channel, "BEFORE", time(before), {
      place: "older",
      limit: pageLines,
    });

    return true;
  }

  private tag(channel: string, tags: Readonly<Record<string, string>>) {
    if (this.stage === "registered")
      this.options.send(formatMessage("TAGMSG", [channel], tags));
  }

  private requestHistory(
    channel: string,
    subcommand: "BEFORE" | "LATEST",
    selector: string,
    request: HistoryRequest,
  ) {
    const key = foldName(channel);
    const limit = Math.min(request.limit, this.historyLimit);

    this.history.set(key, [
      ...(this.history.get(key) ?? []),
      { ...request, limit },
    ]);
    this.options.send(
      formatMessage("CHATHISTORY", [
        subcommand,
        channel,
        selector,
        limit.toString(),
      ]),
    );
  }

  private refuse(reason: string) {
    this.end();
    this.options.emit({ type: "refused", reason });
  }

  /** Everything before the server's welcome. */
  private register(message: IrcMessage) {
    const { command, params } = message;

    if (command === "001") {
      if (this.stage === "signedIn") this.welcome(params[0] ?? "");
      else this.refuse("The chat server let us in without signing in.");

      return;
    }

    const step = this.signIn.receive(message);

    if (step === "accepted") this.stage = "signedIn";
    else if (step !== "pending") this.refuse(step.refused);
    else if (command === "ERROR" || /^4\d\d$/u.test(command))
      this.refuse(params.at(-1) ?? "The chat server refused the connection.");
  }

  private welcome(nick: string) {
    this.stage = "registered";
    this.me = { ...this.me, nick };
    this.options.emit({ type: "welcome" });
    this.join(this.options.channels);
  }

  private take(message: IrcMessage) {
    const whole = this.batches.take(message);

    if (whole === null) return;

    if (!isBatch(whole)) this.live(whole);
    else if (whole.type.endsWith("chathistory")) this.deliverHistory(whole);
    else this.liveBatch(whole);
  }

  private liveBatch(batch: Batch) {
    if (batch.type === "draft/multiline") {
      this.live(joinMultiline(batch));

      return;
    }

    for (const item of batch.items) {
      if (isBatch(item)) this.liveBatch(item);
      else this.live(item);
    }

    this.settle(batch.opening);
  }

  /** Ends the send a message answers, if it answers one. */
  private settle({ tags, command, params }: IrcMessage) {
    const label = tags.get("label") ?? "";
    const settle = this.sends.get(label);

    if (settle === undefined || command === "NOTE" || command === "WARN")
      return;

    this.sends.delete(label);
    settle(
      command === "FAIL" || /^[45]\d\d$/u.test(command)
        ? {
            status: "refused",
            reason: params.at(-1) ?? "The chat server refused the message.",
          }
        : { status: "sent" },
    );
  }

  /** The channel a name means, as the fleet spells it; undefined for others. */
  private channel(name: string | undefined) {
    return this.channels.get(foldName(name ?? ""));
  }

  private live(message: IrcMessage) {
    this.settle(message);

    const { command, params } = message;

    if (command === "005") {
      this.readLimits(params);

      return;
    }

    if (command === "FAIL" && params[0] === "CHATHISTORY") {
      this.failHistory(params);

      return;
    }

    if (/^\d/u.test(command)) {
      this.reply(message);

      return;
    }

    if (command === "QUIT" || command === "NICK") {
      this.everywhere(message);

      return;
    }

    const channel = this.channel(params[0]);

    if (channel !== undefined) this.inChannel(message, channel);
  }

  /** `005`: of the server's limits, only the longest history page matters. */
  private readLimits(params: readonly string[]) {
    for (const param of params) {
      const limit = /^(?:draft\/)?CHATHISTORY=(\d+)$/u.exec(param)?.[1];

      if (limit !== undefined && Number(limit) > 0)
        this.historyLimit = Number(limit);
    }
  }

  /** Numbered replies: topics, names and refused joins. */
  private reply({ command, params }: IrcMessage) {
    const channel = this.channel(command === "353" ? params[2] : params[1]);

    if (channel === undefined) return;

    const key = foldName(channel);
    const last = params.at(-1) ?? "";

    if (command === "331" || command === "332")
      this.options.emit({
        type: "topic",
        channel,
        topic: command === "332" ? last : "",
      });
    else if (command === "353") {
      const names = this.names.get(key) ?? new Map<string, string>();

      for (const name of last.split(" ").filter(Boolean)) {
        const nick = name.replace(/^[~&@%+]+/u, "");

        names.set(foldName(nick), nick);
      }

      this.names.set(key, names);
    } else if (command === "366") {
      this.members.set(key, this.names.get(key) ?? new Map<string, string>());
      this.names.delete(key);
      this.reportMembers(channel);
    } else if (refusedJoins.has(command))
      this.options.emit({ type: "left", channel, reason: last });
  }

  private reportMembers(channel: string) {
    this.options.emit({
      type: "members",
      channel,
      nicks: [...(this.members.get(foldName(channel))?.values() ?? [])],
    });
  }

  /** A quit or a new nick concerns every channel the person is in. */
  private everywhere(message: IrcMessage) {
    const nick = senderNick(message) ?? "";
    const old = foldName(nick);
    const next = message.command === "NICK" ? message.params[0] : undefined;

    if (next !== undefined && old === foldName(this.me.nick))
      this.me = { ...this.me, nick: next };

    for (const [key, members] of this.members) {
      const channel = this.channel(key);

      if (channel === undefined || !members.delete(old)) continue;

      if (next !== undefined) members.set(foldName(next), next);

      this.line(message, channel);
      this.reportMembers(channel);
    }
  }

  private line(message: IrcMessage, channel: string) {
    const line = readLine(message, this.me, this.now());

    if (line !== null) this.options.emit({ type: "line", channel, line });
  }

  private now() {
    return (this.options.now ?? Date.now)();
  }

  private inChannel(message: IrcMessage, channel: string) {
    const nick = senderNick(message) ?? "";
    const { params } = message;

    switch (message.command) {
      case "JOIN": {
        this.joined(message, channel, nick);
        break;
      }

      case "PART": {
        this.line(message, channel);
        this.gone(channel, nick, null);
        break;
      }

      case "KICK": {
        this.line(message, channel);
        this.gone(channel, params[1] ?? "", params[2] ?? "Removed");
        break;
      }

      case "TOPIC": {
        this.line(message, channel);
        this.options.emit({ type: "topic", channel, topic: params[1] ?? "" });
        break;
      }

      case "MARKREAD": {
        const marker = Date.parse(params[1]?.replace("timestamp=", "") ?? "");

        if (!Number.isNaN(marker))
          this.options.emit({ type: "readMarker", channel, time: marker });

        break;
      }

      case "TAGMSG": {
        this.tagged(message, channel, nick);
        break;
      }

      default: {
        this.line(message, channel);
      }
    }
  }

  private joined(message: IrcMessage, channel: string, nick: string) {
    const key = foldName(channel);

    if (!isOwn(message, this.me)) {
      this.members.get(key)?.set(foldName(nick), nick);
      this.line(message, channel);
      this.reportMembers(channel);

      return;
    }

    // The server says so to every new connection, so it makes no line here:
    // the channel's history holds the times we really joined.
    this.options.emit({ type: "joined", channel });

    const anchor = this.options.anchors.get(key);

    if (anchor === undefined)
      this.requestHistory(channel, "LATEST", "*", {
        place: "older",
        limit: pageLines,
      });
    else
      this.requestHistory(
        channel,
        "LATEST",
        anchor.id === null ? time(anchor.time) : `msgid=${anchor.id}`,
        { place: "missed", limit: missedLines },
      );
  }

  private gone(channel: string, nick: string, reason: string | null) {
    if (foldName(nick) === foldName(this.me.nick)) {
      this.members.delete(foldName(channel));
      this.options.emit({ type: "left", channel, reason });
    } else {
      this.members.get(foldName(channel))?.delete(foldName(nick));
      this.reportMembers(channel);
    }
  }

  private tagged(message: IrcMessage, channel: string, nick: string) {
    const change = readReaction(message, this.me, {
      now: this.now(),
      live: true,
    });

    if (change !== null)
      this.options.emit({ type: "reaction", channel, change });

    const state = message.tags.get("+typing");

    if (
      (state === "active" || state === "paused" || state === "done") &&
      !isOwn(message, this.me)
    )
      this.options.emit({ type: "typing", channel, nick, state });
  }

  /** The oldest request a channel's history answers. */
  private answered(key: string) {
    const [request, ...rest] = this.history.get(key) ?? [];

    this.history.set(key, rest);

    return request;
  }

  private deliverHistory(batch: Batch) {
    const channel = this.channel(batch.params[0]);

    if (channel === undefined) return;

    const request = this.answered(foldName(channel));
    const lines: ChatLine[] = [];
    const reactions: ReactionChange[] = [];
    const now = this.now();

    for (const item of batch.items) {
      const message = isBatch(item) ? joinMultiline(item) : item;
      const line = readLine(message, this.me, now);

      if (line !== null) lines.push(line);
      else if (message.command === "TAGMSG") {
        const change = readReaction(message, this.me, {
          now: messageTime(message, now),
          live: false,
        });

        if (change !== null) reactions.push(change);
      }
    }

    this.options.emit({
      type: "history",
      channel,
      place: request?.place ?? "missed",
      lines,
      complete: batch.items.length < (request?.limit ?? Infinity),
    });

    for (const change of reactions)
      this.options.emit({ type: "reaction", channel, change });
  }

  /**
   * `FAIL CHATHISTORY <code> [context…] :<description>` ends the requests
   * of the channels its context names, or every one when it names none.
   */
  private failHistory(params: readonly string[]) {
    const named = new Set(params.slice(2, -1).map((name) => foldName(name)));
    const waiting = [...this.history.keys()];
    const failed = waiting.filter((key) => named.has(key));

    for (const key of failed.length > 0 ? failed : waiting) {
      const channel = this.channel(key);
      const request = this.answered(key);

      if (channel === undefined || request === undefined) continue;

      // What we held may be gone from the server: start from its newest page.
      if (request.place === "missed")
        this.requestHistory(channel, "LATEST", "*", {
          place: "missed",
          limit: pageLines,
        });
      else
        this.options.emit({
          type: "history",
          channel,
          place: "older",
          lines: [],
          complete: false,
        });
    }
  }
}
