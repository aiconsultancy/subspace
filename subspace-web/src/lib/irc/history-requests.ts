import { isBatch, joinMultiline } from "./batches.ts";
import { formatMessage } from "./message.ts";
import { foldName } from "./names.ts";
import { messageTime, readLine, readReaction } from "./read-line.ts";

import type { Batch } from "./batches.ts";
import type {
  Anchor,
  ChatLine,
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
  readonly page: WantedPage;
  readonly limit: number;
}

/** A page of history, and the most lines asked for after an absence. */
const pageLines = 100;
const missedLines = 500;

/**
 * Asked what came after a message it no longer has, the server gives an empty
 * page, as if nothing had been said. A fleet's server keeps messages for 90
 * days, so after an older one than this the newest page is asked for instead.
 */
const oldMs = 30 * 24 * 60 * 60_000;

/** A time as `CHATHISTORY` and `MARKREAD` have it. */
export const timestamp = (milliseconds: number) =>
  `timestamp=${new Date(milliseconds).toISOString()}`;

const selector = ({ id, time }: Anchor) =>
  id === null ? timestamp(time) : `msgid=${id}`;

/** The subcommand that gets a page, where it starts and its lines at most. */
function query(page: WantedPage): readonly [string, string, number] {
  if (page.place === "older")
    return ["BEFORE", selector(page.before), pageLines];

  return page.after === null || page.after.time < Date.now() - oldMs
    ? ["LATEST", "*", pageLines]
    : ["LATEST", selector(page.after), missedLines];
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

  public ask(channel: string, page: WantedPage) {
    const [command, from, wanted] = query(page);
    const limit = Math.min(wanted, this.serverLimit);
    const request = { channel, page, limit };

    this.open.push(request);
    this.options.afterPatience(() => {
      if (this.take(this.open.indexOf(request)) !== undefined)
        this.reportFailure(request);
    });
    this.options.send(
      formatMessage("CHATHISTORY", [command, channel, from, limit.toString()]),
    );
  }

  /** Reads a page; one that nobody asked for is left out. */
  public deliver(batch: Batch, me: Identity) {
    const name = foldName(batch.params[0] ?? "");

    const request = this.take(
      this.open.findIndex(({ channel }) => foldName(channel) === name),
    );

    if (request === undefined) return;

    const { channel, page, limit } = request;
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
        const change = readReaction(message, me, { now, live: false });

        if (change !== null) reactions.push(change);
      }
    }

    this.options.emit({
      type: "history",
      channel,
      wanted: page,
      lines,
      before:
        first === undefined || messages.length < limit
          ? null
          : {
              id: first.tags.get("msgid") ?? null,
              time: messageTime(first, now),
            },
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
    if (request.page.place === "latest" && request.page.after !== null)
      this.ask(request.channel, { place: "latest", after: null });
    else this.reportFailure(request);
  }

  /** Takes an open request out of the queue; undefined for one that is not there. */
  private take(index: number) {
    return index === -1 ? undefined : this.open.splice(index, 1)[0];
  }

  private reportFailure({ channel }: HistoryRequest) {
    this.options.emit({ type: "historyFailed", channel });
  }
}
