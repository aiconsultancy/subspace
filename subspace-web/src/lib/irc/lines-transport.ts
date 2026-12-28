/** An open way to the IRC server that carries one IRC line at a time. */
export interface LineConnection {
  readonly send: (line: string) => void;
  /** Ends it; none of its events follow. */
  readonly close: () => void;
}

export interface LineEvents {
  readonly onOpen: () => void;
  readonly onLine: (line: string) => void;
  /** It ended, or could not be opened. */
  readonly onClose: () => void;
}

/**
 * Opens a connection to a server's address. The chat client knows the
 * network only by this, so another route to the server can take its place.
 */
export type OpenLines = (address: string, events: LineEvents) => LineConnection;

/** The WebSocket subprotocol with one IRC line in each text message. */
const subprotocol = "text.ircv3.net";

export const openWebSocket: OpenLines = (address, events) => {
  const socket = new WebSocket(address, subprotocol);
  const listening = new AbortController();
  const { signal } = listening;

  socket.addEventListener("open", events.onOpen, { signal });
  socket.addEventListener(
    "message",
    ({ data }: MessageEvent<unknown>) => {
      if (typeof data === "string") events.onLine(data);
    },
    { signal },
  );
  socket.addEventListener(
    "close",
    () => {
      listening.abort();
      events.onClose();
    },
    { signal },
  );

  return {
    send(line) {
      if (socket.readyState === WebSocket.OPEN) socket.send(line);
    },
    close() {
      listening.abort();
      socket.close();
    },
  };
};
