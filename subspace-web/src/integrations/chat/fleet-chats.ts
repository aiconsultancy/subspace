import { ChatClient } from "@/lib/irc/chat-client.ts";
import { openWebSocket } from "@/lib/irc/lines-transport.ts";

import { issueChatCredential } from "./credential.ts";

import type { Services } from "@/app/services.ts";
import type { OpenLines } from "@/lib/irc/lines-transport.ts";

/** A fleet whose IRC server a browser can reach. */
export interface ChatFleet {
  readonly id: string;
  /** The server's WebSocket address. */
  readonly address: string;
  /** The server as the API knows it, which issues the password for it. */
  readonly host: string;
  readonly port: number;
  readonly channels: readonly string[];
}

interface OpenChat {
  readonly server: string;
  readonly client: ChatClient;
}

const serverOf = ({ address, host, port }: ChatFleet) =>
  `${address} ${host}:${port}`;

/**
 * The chat of each fleet on screen, one connection for each. All of them
 * close, and what was said is forgotten, when the session ends or the
 * person's access changes. The page then opens them again with `follow`,
 * once it has read which fleets the person can still see.
 */
export class FleetChats {
  private readonly services: Pick<Services, "accessResets" | "api">;
  private readonly open: OpenLines;
  private readonly listeners = new Set<() => void>();
  private chats: ReadonlyMap<string, OpenChat> = new Map();

  public constructor(
    services: Pick<Services, "accessResets" | "api">,
    open: OpenLines = openWebSocket,
  ) {
    this.services = services;
    this.open = open;
  }

  /** Listens for chats that open or close. */
  public readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Lets chats open, until the returned function closes them all. */
  public start() {
    const close = () => {
      this.follow([]);
    };

    const unregister = this.services.accessResets.register(close);

    return () => {
      unregister();
      close();
    };
  }

  public get(fleetId: string): ChatClient | null {
    return this.chats.get(fleetId)?.client ?? null;
  }

  /** Has a chat open for each of these fleets, and for no other. */
  public follow(fleets: readonly ChatFleet[]) {
    const previous = this.chats;

    this.chats = new Map(
      fleets.map((fleet) => {
        const held = previous.get(fleet.id);

        if (held?.server !== serverOf(fleet))
          return [fleet.id, this.openChat(fleet)];

        held.client.setChannels(fleet.channels);

        return [fleet.id, held];
      }),
    );

    const kept = new Set(this.chats.values());

    for (const chat of previous.values())
      if (!kept.has(chat)) chat.client.close();

    for (const listener of this.listeners) listener();
  }

  private openChat(fleet: ChatFleet): OpenChat {
    const { address, host, port, channels } = fleet;

    const client = new ChatClient({
      address,
      channels,
      open: this.open,
      getCredential: async () =>
        issueChatCredential(this.services.api, { host, port }),
    });

    client.start();

    return { server: serverOf(fleet), client };
  }
}
