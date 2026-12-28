import { fleetCapabilities } from "@/mocks/irc-server.ts";

import type { LineEvents, OpenLines } from "@/lib/irc/lines-transport.ts";

/** One connection a client opened, with the test as the server. */
export class TestConnection {
  /** What the client sent and the test has not taken yet. */
  private readonly sent: string[] = [];
  private readonly events: LineEvents;
  private open = true;

  public constructor(events: LineEvents) {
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
  public signIn() {
    const names = fleetCapabilities.replaceAll(/[=]\S+/gu, "");

    this.events.onOpen();
    this.receive(
      `:irc.test CAP * LS :${fleetCapabilities}`,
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

/** Stands in for the network: keeps every connection a client opens. */
export function testNetwork() {
  const connections: TestConnection[] = [];

  const open: OpenLines = (_address, events) => {
    const connection = new TestConnection(events);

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
