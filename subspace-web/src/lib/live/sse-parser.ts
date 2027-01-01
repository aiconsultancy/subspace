/** One server-sent event. */
export interface SseEvent {
  readonly event: string;
  readonly data: string;
  /** The newest ID that the stream sent, empty once it took that away. */
  readonly id: string | null;
}

/**
 * An incremental parser for `text/event-stream` (the WHATWG rules): lines
 * end with CRLF, LF or CR; `:` lines are comments (keepalives); a blank
 * line dispatches the event. An ID on its own is passed on too, as an empty
 * message. Feed it text as it arrives.
 */
export class SseParser {
  private buffer = "";
  private event = "";
  private data: string[] = [];
  private id: string | null = null;
  private sentId: string | null = null;
  private readonly onEvent: (event: SseEvent) => void;

  public constructor(onEvent: (event: SseEvent) => void) {
    this.onEvent = onEvent;
  }

  public push(chunk: string) {
    this.buffer += chunk;

    for (;;) {
      const match = /\r\n|\r|\n/u.exec(this.buffer);

      // A lone CR at the end may be the first half of CRLF; wait for more.
      if (
        !match ||
        (match[0] === "\r" && match.index === this.buffer.length - 1)
      )
        return;

      const line = this.buffer.slice(0, match.index);

      this.buffer = this.buffer.slice(match.index + match[0].length);
      this.line(line);
    }
  }

  private line(line: string) {
    if (line === "") {
      this.dispatch();

      return;
    }

    if (line.startsWith(":")) return;

    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);

    if (value.startsWith(" ")) value = value.slice(1);

    switch (field) {
      case "event": {
        this.event = value;
        break;
      }

      case "data": {
        this.data.push(value);
        break;
      }

      case "id": {
        if (!value.includes("\0")) this.id = value;
        break;
      }

      default: {
        break;
      }
    }
  }

  private dispatch() {
    if (this.data.length > 0 || this.event !== "" || this.id !== this.sentId) {
      this.sentId = this.id;
      this.onEvent({
        event: this.event === "" ? "message" : this.event,
        data: this.data.join("\n"),
        id: this.id,
      });
    }

    this.event = "";
    this.data = [];
  }
}
