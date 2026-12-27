import { isMessage } from "./model.ts";
import { Reactions } from "./reactions.ts";
import { readRequests } from "./requests.ts";

import type { Anchor, ChannelEvent, ChatLine, HistoryPage } from "./model.ts";
import type { ReactionGroup } from "./reactions.ts";
import type { HeldLine, RequestProgress } from "./requests.ts";

/** The most lines held of a channel. */
const mostLines = 10_000;

/** How long a typing notice stands unless it is repeated. */
export const typingMs = { active: 6000, paused: 30_000 };

/** Everything to show of a channel; a new object whenever it changes. */
export interface ChannelView {
  readonly name: string;
  readonly joined: boolean;
  /** Why the server keeps us out, when it does. */
  readonly refusal: string | null;
  readonly topic: string;
  /** The nicks of everyone in the channel. */
  readonly people: readonly string[];
  /** Oldest first, without the notices that `requests` shows. */
  readonly lines: readonly ChatLine[];
  /** The progress of requests, by the message ID of the request. */
  readonly requests: ReadonlyMap<string, RequestProgress>;
  /** By the ID of the message they are on. */
  readonly reactions: ReadonlyMap<string, readonly ReactionGroup[]>;
  /** The time up to which this person has read the channel, on any device. */
  readonly readUntil: number | null;
  readonly unread: number;
  /** How many of the unread messages name us. */
  readonly mentions: number;
  /** Whether older messages are to be had, or on their way. */
  readonly older: "available" | "loading" | "none";
  readonly typing: readonly string[];
}

/** A line's ID, or what tells it apart without one. */
const lineKey = ({ id, time, from, text }: ChatLine) =>
  id ?? `${time} ${from ?? ""} ${text}`;

/** What we hold of one channel, across the connections that brought it. */
export class ChannelLog {
  public readonly name: string;
  private lines: readonly HeldLine[] = [];
  private readonly seen = new Set<string>();
  private readonly reactions = new Reactions();
  private readonly typing = new Map<string, number>();
  /** The connection open now, counted from one. */
  private connection: number | null = null;
  private joined = false;
  private refusal: string | null = null;
  private topic = "";
  private people: readonly string[] = [];
  private readUntil: number | null = null;
  private older: ChannelView["older"] = "loading";
  private view: ChannelView | null = null;

  public constructor(name: string) {
    this.name = name;
  }

  public getView = () => (this.view ??= this.buildView());

  /** The newest message, after which a new connection continues. */
  public getAnchor(): Anchor | null {
    const newest =
      this.lines.findLast(({ line }) => isMessage(line) && line.id !== null) ??
      this.lines.at(-1);

    return newest ? { id: newest.line.id, time: newest.line.time } : null;
  }

  public connected(connection: number) {
    this.connection = connection;
    this.view = null;
  }

  public disconnected() {
    this.connection = null;
    this.joined = false;
    this.typing.clear();

    if (this.older === "loading" && this.lines.length > 0)
      this.older = "available";

    this.view = null;
  }

  public apply(event: ChannelEvent, now: number) {
    switch (event.type) {
      case "history": {
        this.addHistory(event);
        break;
      }

      case "joined": {
        this.joined = true;
        this.refusal = null;
        break;
      }

      case "left": {
        this.joined = false;
        this.refusal = event.reason;
        this.people = [];
        break;
      }

      case "line": {
        // Whoever says something has stopped typing it.
        this.typing.delete(event.line.from ?? "");
        this.hold([...this.lines, ...this.unseen([event.line], true)]);
        break;
      }

      case "members": {
        this.people = event.nicks.toSorted((a, b) => a.localeCompare(b));
        break;
      }

      case "reaction": {
        this.reactions.apply(event.change);
        break;
      }

      case "readMarker": {
        this.readUntil = Math.max(this.readUntil ?? 0, event.time);
        break;
      }

      case "topic": {
        this.topic = event.topic;
        break;
      }

      case "typing": {
        if (event.state === "done") this.typing.delete(event.nick);
        else this.typing.set(event.nick, now + typingMs[event.state]);

        break;
      }
    }

    this.view = null;
  }

  /** Drops typing notices that were not repeated in time. */
  public expireTyping(now: number) {
    for (const [nick, until] of this.typing)
      if (until <= now) this.typing.delete(nick);

    this.view = null;
  }

  /** Starts on the page before the held lines; null when there is none to get. */
  public startOlder() {
    const oldest = this.lines[0]?.line.time;

    if (this.older !== "available" || oldest === undefined) return null;

    this.older = "loading";
    this.view = null;

    return oldest;
  }

  /** Marks everything held as read; null when it already was. */
  public markRead() {
    const newest = this.lines.at(-1)?.line.time;

    if (newest === undefined || newest <= (this.readUntil ?? 0)) return null;

    this.readUntil = newest;
    this.view = null;

    return newest;
  }

  private addHistory({ place, lines, complete }: HistoryPage) {
    if (place === "older") {
      this.hold([...this.unseen(lines, false), ...this.lines]);
      this.older =
        complete || this.lines.length >= mostLines ? "none" : "available";
    } else if (complete)
      this.hold(
        [...this.lines, ...this.unseen(lines, false)].toSorted(
          (a, b) => a.line.time - b.line.time,
        ),
      );
    else {
      // More was said than one page holds. Start again from the page, so
      // that what is between is not left out unnoticed but loads as older.
      const arrived = this.lines.flatMap(({ line, live, connection }) =>
        live && connection === this.connection ? [line] : [],
      );

      this.seen.clear();
      this.hold([...this.unseen(lines, false), ...this.unseen(arrived, true)]);
      this.older = "available";
    }
  }

  /** The lines among `lines` that are not held yet. */
  private unseen(lines: readonly ChatLine[], live: boolean) {
    return lines.flatMap((line): readonly HeldLine[] => {
      const key = lineKey(line);

      if (this.seen.has(key)) return [];

      this.seen.add(key);

      return [{ line, live, connection: this.connection ?? 0 }];
    });
  }

  private hold(lines: readonly HeldLine[]) {
    const extra = lines.length - mostLines;

    for (const { line } of lines.slice(0, Math.max(0, extra)))
      this.seen.delete(lineKey(line));

    this.lines = extra > 0 ? lines.slice(extra) : lines;
  }

  /** Without a marker only what was said while we listened is new. */
  private isUnread({ line, live }: HeldLine) {
    if (line.own || !isMessage(line)) return false;

    return this.readUntil === null ? live : line.time > this.readUntil;
  }

  private buildView(): ChannelView {
    const { progress, rest } = readRequests(this.lines, this.connection);
    const unread = rest.filter((held) => this.isUnread(held));

    return {
      name: this.name,
      joined: this.joined,
      refusal: this.refusal,
      topic: this.topic,
      people: this.people,
      lines: rest.map(({ line }) => line),
      requests: progress,
      reactions: this.reactions.groups(),
      readUntil: this.readUntil,
      unread: unread.length,
      mentions: unread.filter(({ line }) => line.mention).length,
      older: this.older,
      typing: [...this.typing.keys()],
    };
  }
}
