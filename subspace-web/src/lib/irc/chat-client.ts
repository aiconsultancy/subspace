import { backoffMs } from "@/lib/backoff.ts";

import { ChannelLog, typingMs } from "./channel-log.ts";
import { foldName, formatMessage } from "./message.ts";
import { IrcSession } from "./session.ts";

import type { ChannelView } from "./channel-log.ts";
import type { LineConnection, OpenLines } from "./lines-transport.ts";
import type { SendResult, SessionEvent, TypingState } from "./model.ts";
import type { Credential } from "./sign-in.ts";

export type ChatStatus =
  /** `connecting` for the first time, or for a moment to follow a new channel. */
  | { readonly state: "closed" | "connected" | "connecting" }
  /** The connection was lost, or did not come; until one is made again. */
  | { readonly state: "offline"; readonly reason: string };

export interface ChatClientOptions {
  /** The IRC server's WebSocket address. */
  readonly address: string;
  readonly channels: readonly string[];
  readonly open: OpenLines;
  /** Gets a new short-lived password; each connection asks for its own. */
  readonly getCredential: () => Promise<Credential>;
  readonly random?: () => number;
}

const longestRetryMs = 60_000;

/** How long signing in may take, the password included. */
const signInMs = 30_000;

/**
 * A quiet connection is asked for a sign of life, then given up. Proxies
 * often end one that is quiet for a minute.
 */
const quietMs = 45_000;
const answerMs = 15_000;

/** A person who keeps typing says so again after this long. */
const typingRepeatMs = 3000;

const unreachable = "The chat server cannot be reached.";
const unusable = "The browser cannot use this fleet’s chat address.";

/**
 * One fleet's chat: keeps a connection to its IRC server and what was said
 * in its channels. When the connection drops it opens another one, and asks
 * only for what was said since. Everything is in memory, and gone when the
 * client closes.
 */
export class ChatClient {
  private readonly options: ChatClientOptions;
  private readonly logs = new Map<string, ChannelLog>();
  private readonly listeners = new Set<() => void>();
  private readonly typingTimers = new Set<ReturnType<typeof setTimeout>>();
  private readonly typed = new Map<string, number>();
  private status: ChatStatus = { state: "closed" };
  private session: IrcSession | null = null;
  private lines: LineConnection | null = null;
  /** Counts attempts, so that a late answer to an earlier one is dropped. */
  private attempt = 0;
  private failures = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Ends an attempt, or a connection, from which nothing is heard. */
  private patienceTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(options: ChatClientOptions) {
    this.options = options;
    this.setChannels(options.channels);
  }

  public readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  };

  public readonly getStatus = () => this.status;

  /** What there is to show of a channel; null for one that is not followed. */
  public getChannel(channel: string): ChannelView | null {
    return this.logs.get(foldName(channel))?.getView() ?? null;
  }

  public start() {
    if (this.status.state !== "closed") return;

    globalThis.addEventListener("online", this.checkNow);
    globalThis.addEventListener("visibilitychange", this.pageShown);
    this.setStatus({ state: "connecting" });
    void this.connect();
  }

  /** Ends the connection and forgets everything that was said. */
  public close() {
    globalThis.removeEventListener("online", this.checkNow);
    globalThis.removeEventListener("visibilitychange", this.pageShown);
    this.disconnect();
    clearTimeout(this.retryTimer);
    this.logs.clear();
    this.setStatus({ state: "closed" });
  }

  /** Follows these channels and no others. */
  public setChannels(channels: readonly string[]) {
    const wanted = new Set(channels.map((channel) => foldName(channel)));

    const added = channels.filter(
      (channel) => !this.logs.has(foldName(channel)),
    );

    const removed = [...this.logs.keys()].filter((key) => !wanted.has(key));

    if (added.length + removed.length === 0) return;

    for (const key of removed) this.logs.delete(key);

    for (const channel of added)
      this.logs.set(foldName(channel), new ChannelLog(channel));

    // A server tells a new connection about every channel, but says nothing
    // to one that joins a channel its account is already in.
    if (added.length > 0 && this.session !== null) {
      this.setStatus({ state: "connecting" });
      this.reconnect();
    } else this.notify();
  }

  public async send(
    channel: string,
    text: string,
    replyTo: string | null = null,
  ): Promise<SendResult> {
    this.typed.delete(foldName(channel));

    return (
      this.session?.send(channel, text, replyTo) ?? {
        status: "refused",
        reason: "Not connected.",
      }
    );
  }

  public react(
    channel: string,
    messageId: string,
    reaction: string,
    add: boolean,
  ) {
    this.session?.react(channel, messageId, reaction, add);
  }

  /** Tells the channel that we are typing, or have stopped. */
  public setTyping(channel: string, state: TypingState) {
    const key = foldName(channel);
    const now = Date.now();
    const last = this.typed.get(key);

    if (
      state === "active"
        ? last !== undefined && now - last < typingRepeatMs
        : last === undefined
    )
      return;

    if (state === "active") this.typed.set(key, now);
    else this.typed.delete(key);

    this.session?.setTyping(channel, state);
  }

  /** Marks what is held of a channel as read, on every device; so not offline. */
  public markRead(channel: string) {
    if (this.status.state !== "connected") return;

    const until = this.logs.get(foldName(channel))?.markRead() ?? null;

    if (until === null) return;

    this.session?.markRead(channel, until);
    this.notify();
  }

  /** Asks for the page before the held messages, or again for one that failed. */
  public loadOlder(channel: string) {
    if (this.status.state !== "connected") return;

    const page = this.logs.get(foldName(channel))?.startPage() ?? null;

    if (page === null) return;

    this.session?.loadHistory(channel, page);
    this.notify();
  }

  /** Goes back into a channel that the person left, perhaps on another device. */
  public join(channel: string) {
    this.session?.join(channel);
  }

  /**
   * Tries at once to connect, or makes sure that a connection still works:
   * after the computer slept, or the page was hidden, it may not.
   */
  public readonly checkNow = () => {
    if (this.status.state === "offline") this.reconnect();
    else if (this.status.state === "connected") this.askForLife();
  };

  private readonly pageShown = () => {
    if (document.visibilityState === "visible") this.checkNow();
  };

  private reconnect() {
    this.disconnect();
    void this.connect();
  }

  private async connect() {
    clearTimeout(this.retryTimer);
    this.attempt += 1;

    const { attempt } = this;

    this.retryAfter(signInMs);

    let credential: Credential;

    try {
      credential = await this.options.getCredential();
    } catch (error) {
      if (attempt === this.attempt)
        this.retry(error instanceof Error ? error.message : unreachable);

      return;
    }

    if (attempt !== this.attempt) return;

    const session = new IrcSession({
      credential,
      channels: [...this.logs.values()].map(({ name }) => name),
      wantedPage: (channel) =>
        this.logs.get(foldName(channel))?.startNextPage() ?? null,
      send: (line) => {
        this.lines?.send(line);
      },
      emit: (event) => {
        this.apply(event);
      },
    });

    this.session = session;

    try {
      this.lines = this.options.open(this.options.address, {
        onOpen: () => {
          session.start();
        },
        onLine: (line) => {
          if (this.status.state === "connected") this.watchQuiet();

          session.receive(line);
        },
        onClose: () => {
          this.retry(unreachable);
        },
      });
    } catch {
      // A browser refuses an insecure address on a secure page.
      this.retry(unusable);
    }
  }

  private apply(event: SessionEvent) {
    if (event.type === "refused") this.retry(event.reason);
    else if (event.type === "welcome") {
      this.failures = 0;

      for (const log of this.logs.values()) log.connected(this.attempt);

      this.setStatus({ state: "connected" });
      this.watchQuiet();
    } else {
      const log = this.logs.get(foldName(event.channel));

      if (log === undefined) return;

      log.apply(event, Date.now());

      if (event.type === "typing" && event.state !== "done")
        this.expireTyping(log, typingMs[event.state]);

      this.notify();
    }
  }

  private expireTyping(log: ChannelLog, delay: number) {
    const timer = setTimeout(() => {
      this.typingTimers.delete(timer);
      log.expireTyping(Date.now());
      this.notify();
    }, delay);

    this.typingTimers.add(timer);
  }

  private retryAfter(delay: number) {
    clearTimeout(this.patienceTimer);
    this.patienceTimer = setTimeout(() => {
      this.retry(unreachable);
    }, delay);
  }

  /** Gives a connection up that has been silent for too long. */
  private watchQuiet() {
    clearTimeout(this.patienceTimer);
    this.patienceTimer = setTimeout(() => {
      this.askForLife();
    }, quietMs);
  }

  private askForLife() {
    this.lines?.send(formatMessage("PING", ["subspace"]));
    this.retryAfter(answerMs);
  }

  private retry(reason: string) {
    this.disconnect();
    this.retryTimer = setTimeout(
      () => {
        void this.connect();
      },
      backoffMs(this.failures, longestRetryMs, this.options.random),
    );
    this.failures += 1;
    this.setStatus({ state: "offline", reason });
  }

  private disconnect() {
    // From here on nothing of this attempt counts.
    this.attempt += 1;
    clearTimeout(this.patienceTimer);

    for (const timer of this.typingTimers) clearTimeout(timer);

    this.typingTimers.clear();
    this.typed.clear();

    const { session, lines } = this;

    this.session = null;
    this.lines = null;
    lines?.close();
    session?.end();

    for (const log of this.logs.values()) log.disconnected();
  }

  private setStatus(status: ChatStatus) {
    this.status = status;
    this.notify();
  }

  private notify() {
    for (const listener of this.listeners) listener();
  }
}
