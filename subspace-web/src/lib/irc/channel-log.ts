import { isMessage } from "./model.ts";
import { Reactions } from "./reactions.ts";
import { readRequests } from "./requests.ts";

import type {
  Anchor,
  ChannelEvent,
  ChatLine,
  HistoryPage,
  Person,
  WantedPage,
} from "./model.ts";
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
  /** Everyone in the channel, by nick. */
  readonly people: readonly Person[];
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
  /** Whether more messages are to be had, are on their way, or did not come. */
  readonly older: "available" | "failed" | "loading" | "none";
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
  private people: readonly Person[] = [];
  private readUntil: number | null = null;
  /** How the page of history stands that was asked for last. */
  private page: "failed" | "idle" | "loading" = "loading";
  /** After what something may have passed unseen; null when nothing has. */
  private gap: { readonly after: Anchor | null } | null = { after: null };
  /** Where the next older page ends; null when there is nothing older. */
  private before: Anchor | null = null;
  /** What takes long to work out, kept until it changes. */
  private said: ReturnType<typeof readRequests> | null = null;
  private reacted: ChannelView["reactions"] | null = null;
  private view: ChannelView | null = null;

  public constructor(name: string) {
    this.name = name;
  }

  public getView = () => (this.view ??= this.buildView());

  /** Starts on more history; null while a page is on its way, or without more. */
  public startPage() {
    return this.page === "loading" ? null : this.startNextPage();
  }

  /** Starts on what was missed, else on what is older; null without either. */
  public startNextPage(): WantedPage | null {
    if (this.gap === null && this.before === null) return null;

    this.page = "loading";
    this.view = null;

    return this.gap === null
      ? this.before && { place: "older", before: this.before }
      : { place: "latest", after: this.gap.after };
  }

  public connected(connection: number) {
    this.connection = connection;
    this.said = null;
    this.view = null;
  }

  public disconnected() {
    this.connection = null;
    this.joined = false;
    this.typing.clear();
    this.miss();
    // The first page is asked for again as soon as we are back.
    this.page = this.gap?.after === null ? "loading" : "idle";
    this.said = null;
    this.view = null;
  }

  public apply(event: ChannelEvent, now: number) {
    switch (event.type) {
      case "history": {
        this.addHistory(event);
        break;
      }

      case "historyFailed": {
        this.page = "failed";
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
        this.miss();
        break;
      }

      case "line": {
        // Whoever says something has stopped typing it.
        this.typing.delete(event.line.from ?? "");
        this.hold([...this.lines, ...this.unseen([event.line], true)]);
        break;
      }

      case "members": {
        this.people = event.people.toSorted((a, b) =>
          a.nick.localeCompare(b.nick),
        );
        break;
      }

      case "reaction": {
        this.reactions.apply(event.change);
        this.reacted = null;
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

  /** Marks everything held as read; null when it already was. */
  public markRead() {
    const newest = this.lines.at(-1)?.line.time;

    if (newest === undefined || newest <= (this.readUntil ?? 0)) return null;

    this.readUntil = newest;
    this.view = null;

    return newest;
  }

  /** From now on things may be said that we do not see. */
  private miss() {
    // What came after an earlier gap does not close it.
    if (this.gap !== null) return;

    const newest =
      this.lines.findLast(({ line }) => isMessage(line) && line.id !== null) ??
      this.lines.at(-1);

    this.gap = {
      after: newest ? { id: newest.line.id, time: newest.line.time } : null,
    };
  }

  private addHistory({ wanted, lines, oldest, complete }: HistoryPage) {
    this.page = "idle";

    // Since it was asked for, what is held began again from another page.
    if (wanted.place === "older" && wanted.before !== this.before) return;

    // More was said than one page holds. Keep only what goes with the page,
    // so that what lies between is not left out unnoticed but loads as older.
    if (wanted.place === "latest" && !complete) {
      this.lines = this.lines.filter(
        ({ line }) => oldest !== null && line.time >= oldest.time,
      );
      this.seen.clear();

      for (const { line } of this.lines) this.seen.add(lineKey(line));
    }

    const page = this.unseen(lines, false);

    // Of the same millisecond, the page came after what was held at the gap,
    // and before anything else.
    const gapTime =
      wanted.place === "latest" ? (this.gap?.after?.time ?? 0) : 0;

    this.hold(
      [
        ...this.lines.filter(({ line }) => line.time <= gapTime),
        ...page,
        ...this.lines.filter(({ line }) => line.time > gapTime),
      ].toSorted((a, b) => a.line.time - b.line.time),
    );

    if (wanted.place === "older" || !complete)
      this.before = complete || this.lines.length >= mostLines ? null : oldest;

    if (wanted.place === "latest") this.gap = null;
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
    this.said = null;
  }

  /** Without a marker only what was said while we listened is new. */
  private isUnread({ line, live }: HeldLine) {
    if (line.own || !isMessage(line)) return false;

    return this.readUntil === null ? live : line.time > this.readUntil;
  }

  private getOlder(): ChannelView["older"] {
    if (this.page !== "idle") return this.page;

    return this.before === null ? "none" : "available";
  }

  private buildView(): ChannelView {
    this.said ??= readRequests(this.lines, this.connection);
    this.reacted ??= this.reactions.groups();

    const { progress, rest, lines } = this.said;
    const unread = rest.filter((held) => this.isUnread(held));

    return {
      name: this.name,
      joined: this.joined,
      refusal: this.refusal,
      topic: this.topic,
      people: this.people,
      lines,
      requests: progress,
      reactions: this.reacted,
      readUntil: this.readUntil,
      unread: unread.length,
      mentions: unread.filter(({ line }) => line.mention).length,
      older: this.getOlder(),
      typing: [...this.typing.keys()],
    };
  }
}
