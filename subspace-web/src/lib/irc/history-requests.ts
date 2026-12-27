import { isBatch, joinMultiline } from "./batches.ts";
import { foldName, formatMessage } from "./message.ts";
import { messageTime, readLine, readReaction } from "./read-line.ts";

import type { Batch } from "./batches.ts";
import type {
  Anchor,
  ChatLine,
  HistoryPage,
  ReactionChange,
  SessionEvent,
  WantedPage,
} from "./model.ts";
import type { Identity } from "./read-line.ts";

export interface HistoryRequestsOptions {
  readonly send: (line: string) => void;
  readonly emit: (event: SessionEvent) => void;
  /** Runs `giveUp` when the server has had long enough to answer. */
  readonly afterPatience: (giveUp: () => void) => void;
}

interface HistoryRequest {
  readonly channel: string;
  readonly place: HistoryPage["place"];
  /** Where the page starts; `*` for the newest one. */
  readonly selector: string;
  readonly limit: number;
}

/** A page of history, and the most lines asked for after an absence. */
const pageLines = 100;
const missedLines = 500;

/** The selector of a channel's newest page. */
const newest = "*";

/** A time as `CHATHISTORY` and `MARKREAD` have it. */
export const timestamp = (milliseconds: number) =>
  `timestamp=${new Date(milliseconds).toISOString()}`;

function selectorOf(anchor: Anchor | null) {
  if (anchor === null) return newest;

  return anchor.id === null ? timestamp(anchor.time) : `msgid=${anchor.id}`;
}

/** Asks for pages of history on one connection, and reads the answers. */
export class HistoryRequests {
  private readonly options: HistoryRequestsOptions;
  /** What was asked and not answered yet; the server answers in order. */
  private readonly open: HistoryRequest[] = [];
  private serverLimit = Infinity;

  public constructor(options: HistoryRequestsOptions) {
    this.options = options;
  }

  /** `005` tells the longest page the server gives. */
  public readLimit(params: readonly string[]) {
    for (const param of params) {
      const limit = /^(?:draft\/)?CHATHISTORY=(\d+)$/u.exec(param)?.[1];

      if (limit !== undefined && Number(limit) > 0)
        this.serverLimit = Number(limit);
    }
  }

  public ask(channel: string, { place, anchor }: WantedPage) {
    this.request({
      channel,
      place,
      selector: selectorOf(anchor),
      limit: place === "older" ? pageLines : missedLines,
    });
  }

  /** Reads a page; one that nobody asked for is left out. */
  public deliver(batch: Batch, me: Identity) {
    const name = foldName(batch.params[0] ?? "");

    const request = this.take(
      this.open.findIndex(({ channel }) => foldName(channel) === name),
    );

    if (request === undefined) return;

    const { channel, place, limit } = request;
    const lines: ChatLine[] = [];
    const reactions: ReactionChange[] = [];
    const now = Date.now();

    const messages = batch.items.map((item) =>
      isBatch(item) ? joinMultiline(item) : item,
    );

    const [first] = messages;

    for (const message of messages) {
      const line = readLine(message, me, now);

      if (line !== null) lines.push(line);
      else if (message.command === "TAGMSG") {
        const change = readReaction(message, me, {
          now: messageTime(message, now),
          live: false,
        });

        if (change !== null) reactions.push(change);
      }
    }

    this.options.emit({
      type: "history",
      channel,
      place,
      lines,
      oldest: first
        ? { id: first.tags.get("msgid") ?? null, time: messageTime(first, now) }
        : null,
      complete: messages.length < limit,
    });

    for (const change of reactions)
      this.options.emit({ type: "reaction", channel, change });
  }

  /**
   * `FAIL CHATHISTORY <code> [context…] :<description>` ends the oldest
   * request for the channel its context names, or of all when it names none.
   */
  public fail(params: readonly string[]) {
    const named = params.slice(2, -1).find((name) => name.startsWith("#"));

    const request = this.take(
      named === undefined
        ? 0
        : this.open.findIndex(
            ({ channel }) => foldName(channel) === foldName(named),
          ),
    );

    if (request === undefined) return;

    // What we held may be gone from the server: start from its newest page.
    if (request.place === "missed" && request.selector !== newest)
      this.request({ ...request, selector: newest, limit: pageLines });
    else this.reportFailure(request);
  }

  private request(wanted: HistoryRequest) {
    const { channel, place, selector } = wanted;
    const limit = Math.min(wanted.limit, this.serverLimit);
    const request = { ...wanted, limit };

    this.open.push(request);
    this.options.afterPatience(() => {
      if (this.take(this.open.indexOf(request)) !== undefined)
        this.reportFailure(request);
    });
    this.options.send(
      formatMessage("CHATHISTORY", [
        place === "older" && selector !== newest ? "BEFORE" : "LATEST",
        channel,
        selector,
        limit.toString(),
      ]),
    );
  }

  /** Takes an open request out of the queue; undefined for one that is not there. */
  private take(index: number) {
    return index === -1 ? undefined : this.open.splice(index, 1)[0];
  }

  private reportFailure({ channel }: HistoryRequest) {
    this.options.emit({ type: "historyFailed", channel });
  }
}
