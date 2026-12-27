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
  WantedPage,
} from "./model.ts";
import type { Identity } from "./read-line.ts";
import type { Credential } from "./sign-in.ts";

export interface SessionOptions {
  readonly credential: Credential;
  /** The channels to be in; everything about others is ignored. */
  readonly channels: readonly string[];
  /** The page of a channel's history to ask for on entering it. */
  readonly wantedPage: (channel: string) => WantedPage | null;
  readonly send: (line: string) => void;
  readonly emit: (event: SessionEvent) => void;
}

interface HistoryRequest {
  readonly channel: Channel;
  readonly subcommand: "BEFORE" | "LATEST";
  /** Where the page starts; `*` for the newest one. */
  readonly selector: string;
  readonly place: HistoryPage["place"];
  readonly limit: number;
}

/** What a connection knows of one channel. */
interface Channel {
  /** Spelt as the fleet's directory has it. */
  readonly name: string;
  /** Everyone in it, by folded nick. */
  members: Map<string, string>;
  /** Names still arriving, until the server ends the list. */
  arriving: Map<string, string>;
}

/** A page of history, and the most lines asked for after an absence. */
const pageLines = 100;
const missedLines = 500;

/** How long the server may take to answer a send or a request for history. */
const patienceMs = 30_000;

/** `JOIN` names several channels at once, within one line. */
const joinLength = 400;

/** The selector of a channel's newest page. */
const newest = "*";

const time = (milliseconds: number) =>
  `timestamp=${new Date(milliseconds).toISOString()}`;

const selectorOf = (anchor: Anchor | null) => {
  if (anchor === null) return newest;

  return anchor.id === null ? time(anchor.time) : `msgid=${anchor.id}`;
};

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
  private readonly options: Omit<SessionOptions, "channels" | "credential">;
  private readonly signIn: SignIn;
  private readonly batches = new Batches();
  /** By folded name. */
  private readonly channels: ReadonlyMap<string, Channel>;
  /** What was asked and not answered yet; the server answers in order. */
  private readonly requests: HistoryRequest[] = [];
  /** The folded nicks of those the server says are away. */
  private readonly away = new Set<string>();
  private readonly sends = new Map<string, (result: SendResult) => void>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private me: Identity;
  private stage: "ended" | "registered" | "signedIn" | "signingIn" =
    "signingIn";
  private historyLimit = Infinity;
  private references = 0;

  public constructor({ credential, channels, ...options }: SessionOptions) {
    this.options = options;
    this.signIn = new SignIn(credential, options.send);
    this.me = { nick: credential.account, account: credential.account };
    this.channels = new Map(
      channels.map((name) => [
        foldName(name),
        {
          name,
          members: new Map(),
          arriving: new Map(),
        },
      ]),
    );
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

    for (const timer of this.timers) clearTimeout(timer);

    this.timers.clear();

    for (const settle of this.sends.values()) settle({ status: "unconfirmed" });

    this.sends.clear();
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
    this.afterPatience(() => {
      if (this.sends.delete(label)) resolve({ status: "unconfirmed" });
    });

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

  /** Asks for a page of a channel's history. */
  public loadHistory(name: string, { place, anchor }: WantedPage) {
    const channel = this.channel(name);

    if (this.stage === "registered" && channel !== undefined)
      this.requestHistory({
        channel,
        subcommand: place === "older" && anchor !== null ? "BEFORE" : "LATEST",
        selector: selectorOf(anchor),
        place,
        limit: place === "older" ? pageLines : missedLines,
      });
  }

  /** Goes back into a channel that was left, on this device or another. */
  public join(name: string) {
    const channel = this.channel(name);

    if (this.stage === "registered" && channel !== undefined)
      this.options.send(formatMessage("JOIN", [channel.name]));
  }

  private tag(channel: string, tags: Readonly<Record<string, string>>) {
    if (this.stage === "registered")
      this.options.send(formatMessage("TAGMSG", [channel], tags));
  }

  private requestHistory(wanted: HistoryRequest) {
    const limit = Math.min(wanted.limit, this.historyLimit);
    const request = { ...wanted, limit };

    this.requests.push(request);
    this.afterPatience(() => {
      const index = this.requests.indexOf(request);

      if (index === -1) return;

      this.requests.splice(index, 1);
      this.reportFailure(request);
    });
    this.options.send(
      formatMessage("CHATHISTORY", [
        wanted.subcommand,
        wanted.channel.name,
        wanted.selector,
        limit.toString(),
      ]),
    );
  }

  private reportFailure({ channel }: HistoryRequest) {
    this.options.emit({ type: "historyFailed", channel: channel.name });
  }

  /** Gives up on an answer that does not come, unless the connection ends first. */
  private afterPatience(giveUp: () => void) {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      giveUp();
    }, patienceMs);

    this.timers.add(timer);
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
    this.joinChannels();
  }

  /** Joins every channel, as many at once as fit in a line. */
  private joinChannels() {
    let names: string[] = [];

    const send = () => {
      if (names.length > 0)
        this.options.send(formatMessage("JOIN", [names.join(",")]));
    };

    for (const { name } of this.channels.values()) {
      if ([...names, name].join(",").length > joinLength) {
        send();
        names = [];
      }

      names.push(name);
    }

    send();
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

  /** One of our channels; undefined for any other name. */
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

    if (command === "AWAY") {
      this.awayChanged(message);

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

    const last = params.at(-1) ?? "";

    if (command === "331" || command === "332")
      this.options.emit({
        type: "topic",
        channel: channel.name,
        topic: command === "332" ? last : "",
      });
    else if (command === "353")
      for (const name of last.split(" ").filter(Boolean)) {
        const nick = name.replace(/^[~&@%+]+/u, "");

        channel.arriving.set(foldName(nick), nick);
      }
    else if (command === "366") {
      channel.members = channel.arriving;
      channel.arriving = new Map();
      this.reportMembers(channel);
      this.options.send(formatMessage("WHO", [channel.name]));
    } else if (command === "352")
      this.setAway(params[5] ?? "", params[6]?.startsWith("G") ?? false);
    else if (command === "315") this.reportAway(channel);
    else if (refusedJoins.has(command))
      this.options.emit({ type: "left", channel: channel.name, reason: last });
  }

  private reportMembers({ name, members }: Channel) {
    this.options.emit({
      type: "members",
      channel: name,
      nicks: [...members.values()],
    });
  }

  private setAway(nick: string, away: boolean) {
    if (away) this.away.add(foldName(nick));
    else this.away.delete(foldName(nick));
  }

  private reportAway({ name, members }: Channel) {
    this.options.emit({
      type: "away",
      channel: name,
      nicks: [...members].flatMap(([key, nick]) =>
        this.away.has(key) ? [nick] : [],
      ),
    });
  }

  /** `AWAY` with a reason when someone goes, and without one when they return. */
  private awayChanged(message: IrcMessage) {
    const nick = senderNick(message) ?? "";

    this.setAway(nick, message.params.length > 0);

    for (const channel of this.channels.values())
      if (channel.members.has(foldName(nick))) this.reportAway(channel);
  }

  /** A quit or a new nick concerns every channel the person is in. */
  private everywhere(message: IrcMessage) {
    const old = foldName(senderNick(message) ?? "");
    const next = message.command === "NICK" ? message.params[0] : undefined;

    if (next !== undefined && old === foldName(this.me.nick))
      this.me = { ...this.me, nick: next };

    for (const channel of this.channels.values()) {
      if (!channel.members.delete(old)) continue;

      if (next !== undefined) channel.members.set(foldName(next), next);

      this.line(message, channel);
      this.reportMembers(channel);
    }
  }

  private line(message: IrcMessage, { name }: Channel) {
    const line = readLine(message, this.me, Date.now());

    if (line !== null) this.options.emit({ type: "line", channel: name, line });
  }

  private inChannel(message: IrcMessage, channel: Channel) {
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
        this.options.emit({
          type: "topic",
          channel: channel.name,
          topic: params[1] ?? "",
        });
        break;
      }

      case "MARKREAD": {
        const marker = Date.parse(params[1]?.replace("timestamp=", "") ?? "");

        if (!Number.isNaN(marker))
          this.options.emit({
            type: "readMarker",
            channel: channel.name,
            time: marker,
          });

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

  private joined(message: IrcMessage, channel: Channel, nick: string) {
    if (!isOwn(message, this.me)) {
      channel.members.set(foldName(nick), nick);
      this.line(message, channel);
      this.reportMembers(channel);

      return;
    }

    // The server says so to every new connection, so it makes no line here:
    // the channel's history holds the times we really joined.
    this.options.emit({ type: "joined", channel: channel.name });

    const page = this.options.wantedPage(channel.name);

    if (page !== null) this.loadHistory(channel.name, page);
  }

  private gone(channel: Channel, nick: string, reason: string | null) {
    if (foldName(nick) === foldName(this.me.nick)) {
      channel.members.clear();
      this.options.emit({ type: "left", channel: channel.name, reason });
    } else {
      channel.members.delete(foldName(nick));
      this.reportMembers(channel);
    }
  }

  private tagged(message: IrcMessage, { name }: Channel, nick: string) {
    const change = readReaction(message, this.me, {
      now: Date.now(),
      live: true,
    });

    if (change !== null)
      this.options.emit({ type: "reaction", channel: name, change });

    const state = message.tags.get("+typing");

    if (
      (state === "active" || state === "paused" || state === "done") &&
      !isOwn(message, this.me)
    )
      this.options.emit({ type: "typing", channel: name, nick, state });
  }

  /** Takes the request that an answer about `channel`, or about none, is to. */
  private answered(channel: Channel | undefined) {
    const index =
      channel === undefined
        ? 0
        : this.requests.findIndex((request) => request.channel === channel);

    return index === -1 ? undefined : this.requests.splice(index, 1)[0];
  }

  private deliverHistory(batch: Batch) {
    const channel = this.channel(batch.params[0]);
    const request = channel && this.answered(channel);

    if (request === undefined) return;

    const { name } = request.channel;
    const lines: ChatLine[] = [];
    const reactions: ReactionChange[] = [];
    const now = Date.now();

    const messages = batch.items.map((item) =>
      isBatch(item) ? joinMultiline(item) : item,
    );

    const [first] = messages;

    for (const message of messages) {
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
      channel: name,
      place: request.place,
      lines,
      oldest: first
        ? { id: first.tags.get("msgid") ?? null, time: messageTime(first, now) }
        : null,
      complete: messages.length < request.limit,
    });

    for (const change of reactions)
      this.options.emit({ type: "reaction", channel: name, change });
  }

  /**
   * `FAIL CHATHISTORY <code> [context…] :<description>` ends the oldest
   * request for the channel its context names, or of all when it names none.
   */
  private failHistory(params: readonly string[]) {
    const [named] = params
      .slice(2, -1)
      .flatMap((name) => this.channel(name) ?? []);

    const request = this.answered(named);

    if (request === undefined) return;

    // What we held may be gone from the server: start from its newest page.
    if (request.place === "missed" && request.selector !== newest)
      this.requestHistory({ ...request, selector: newest, limit: pageLines });
    else this.reportFailure(request);
  }
}
