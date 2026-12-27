import { backoffMs } from "@/lib/backoff.ts";

import { ChannelLog, typingMs } from "./channel-log.ts";
import { formatMessage } from "./message.ts";
import { foldName } from "./names.ts";
import { IrcSession } from "./session.ts";

import type { ChannelView } from "./channel-log.ts";
import type { LineConnection, OpenLines } from "./lines-transport.ts";
import type {
  ChannelEvent,
  SendDetails,
  SendResult,
  TypingState,
} from "./model.ts";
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
  /** Null until the server lets us in, and again once the connection is lost. */
  private session: IrcSession | null = null;
  private wire: LineConnection | null = null;
  /** Counts attempts, so that a late answer to an earlier one is dropped. */
  private attempt = 0;
  private failures = 0;
  /** Runs what comes next if nothing else happens first. */
  private timer: ReturnType<typeof setTimeout> | undefined;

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
    if (added.length > 0 && this.wire !== null) {
      this.reconnect();
      this.setStatus({ state: "connecting" });
    } else this.notify();
  }

  public async send(
    channel: string,
    text: string,
    details: SendDetails = {},
  ): Promise<SendResult> {
    this.typed.delete(foldName(channel));

    return (
      this.session?.send(channel, text, details) ?? {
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

  /**
   * Marks what is held of a channel as read, on every device. False when it
   * cannot: while offline, or while something may be missing before the newest
   * message, which nobody can have seen.
   */
  public markRead(channel: string) {
    const log = this.logs.get(foldName(channel));

    if (this.session === null || log === undefined || log.hasGap())
      return false;

    const until = log.markRead();

    if (until !== null) {
      this.session.markRead(channel, until);
      this.notify();
    }

    return true;
  }

  /** Asks for the page before the held messages, or again for one that failed. */
  public loadOlder(channel: string) {
    if (this.session === null) return;

    const page = this.logs.get(foldName(channel))?.startPage() ?? null;

    if (page === null) return;

    this.session.loadHistory(channel, page);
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
    this.attempt += 1;

    const { attempt } = this;

    this.next(signInMs, () => {
      this.retry(unreachable);
    });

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
      send: (line) => {
        this.wire?.send(line);
      },
      emit: (event) => {
        if (event.type === "welcome") this.connected(session);
        else if (event.type === "refused") this.retry(event.reason);
        else this.apply(event);
      },
    });

    try {
      this.wire = this.options.open(this.options.address, {
        onOpen: () => {
          session.start();
        },
        onLine: (line) => {
          if (this.session !== null) this.watchQuiet();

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

  private connected(session: IrcSession) {
    this.session = session;
    this.failures = 0;

    for (const log of this.logs.values()) log.connected(this.attempt);

    this.setStatus({ state: "connected" });
    this.watchQuiet();
  }

  private apply(event: ChannelEvent) {
    const { channel } = event;
    const log = this.logs.get(foldName(channel));

    if (log === undefined) return;

    log.apply(event, Date.now());

    if (event.type === "joined") {
      const page = log.startNextPage();

      if (page !== null) this.session?.loadHistory(channel, page);
    } else if (event.type === "typing" && event.state !== "done")
      this.expireTyping(log, typingMs[event.state]);

    this.notify();
  }

  private expireTyping(log: ChannelLog, delay: number) {
    const timer = setTimeout(() => {
      this.typingTimers.delete(timer);
      log.expireTyping(Date.now());
      this.notify();
    }, delay);

    this.typingTimers.add(timer);
  }

  private next(delay: number, action: () => void) {
    clearTimeout(this.timer);
    this.timer = setTimeout(action, delay);
  }

  /** Gives a connection up that has been silent for too long. */
  private watchQuiet() {
    this.next(quietMs, () => {
      this.askForLife();
    });
  }

  private askForLife() {
    this.wire?.send(formatMessage("PING", ["subspace"]));
    this.next(answerMs, () => {
      this.retry(unreachable);
    });
  }

  private retry(reason: string) {
    this.disconnect();
    this.next(
      backoffMs(this.failures, longestRetryMs, this.options.random),
      () => {
        void this.connect();
      },
    );
    this.failures += 1;
    this.setStatus({ state: "offline", reason });
  }

  private disconnect() {
    // From here on nothing of this attempt counts.
    this.attempt += 1;
    clearTimeout(this.timer);

    for (const timer of this.typingTimers) clearTimeout(timer);

    this.typingTimers.clear();
    this.typed.clear();

    const { session, wire } = this;

    this.session = null;
    this.wire = null;
    wire?.close();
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
