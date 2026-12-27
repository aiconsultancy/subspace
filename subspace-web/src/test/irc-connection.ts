import type { LineEvents, OpenLines } from "@/lib/irc/lines-transport.ts";

/** One connection a client opened, with the test as the server. */
export class TestConnection {
  public readonly address: string;
  /** What the client sent and the test has not taken yet. */
  private readonly sent: string[] = [];
  private readonly events: LineEvents;
  private open = true;

  public constructor(address: string, events: LineEvents) {
    this.address = address;
    this.events = events;
  }

  public get isOpen() {
    return this.open;
  }

  public takeSent() {
    return this.sent.splice(0);
  }

  public receive(...lines: readonly string[]) {
    for (const line of lines) if (this.open) this.events.onLine(line);
  }

  /** The network fails. */
  public drop() {
    this.open = false;
    this.events.onClose();
  }

  /** Lets the client in as a fleet's server does, but for its welcome. */
  public signIn(capabilities = fleetCapabilities) {
    const names = capabilities.replaceAll(/[=]\S+/gu, "");

    this.events.onOpen();
    this.receive(
      `:irc.test CAP * LS :${capabilities}`,
      `:irc.test CAP * ACK :${names}`,
      "AUTHENTICATE +",
      ":irc.test 903 * :Authentication successful",
    );
  }

  public asLines() {
    return {
      send: (line: string) => {
        if (this.open) this.sent.push(line);
      },
      close: () => {
        this.open = false;
      },
    };
  }
}

/** What a fleet's IRC server offers. */
export const fleetCapabilities =
  "account-tag batch draft/chathistory draft/event-playback draft/multiline=max-bytes=4096,max-lines=100 draft/read-marker echo-message labeled-response message-tags sasl=PLAIN server-time standard-replies";

/** Stands in for the network: keeps every connection a client opens. */
export function testNetwork() {
  const connections: TestConnection[] = [];

  const open: OpenLines = (address, events) => {
    const connection = new TestConnection(address, events);

    connections.push(connection);

    return connection.asLines();
  };

  return {
    open,
    connections,
    /** The newest one. */
    get latest() {
      const connection = connections.at(-1);

      if (connection === undefined)
        throw new Error("The client opened no connection.");

      return connection;
    },
  };
}
