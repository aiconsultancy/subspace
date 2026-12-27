import { ChatClient } from "@/lib/irc/chat-client.ts";
import { openWebSocket } from "@/lib/irc/lines-transport.ts";

import { isBlocked } from "./blocked-addresses.ts";
import { issueChatCredential } from "./credential.ts";

import type { Services } from "@/app/services.ts";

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

/** Shown as the reason why a fleet's chat is not connected. */
const needsReload =
  "This fleet’s chat address was added after you opened this page. Reload the page to connect.";

const serverOf = ({ address, host, port }: ChatFleet) =>
  `${address} ${host}:${port}`;

/**
 * The chat of each fleet on screen, one connection for each. All of them
 * close, and what was said is forgotten, when the session ends or the
 * person's access changes. They open again with `follow`, once the page has
 * read anew which fleets the person can still see.
 */
export class FleetChats {
  private readonly services: Pick<Services, "accessResets" | "api">;
  private readonly listeners = new Set<() => void>();
  private chats: ReadonlyMap<string, OpenChat> = new Map();
  private started = false;
  /** When the person's access last changed; a fleet read before is not opened. */
  private changedAt = 0;
  private version = 0;

  public constructor(services: Pick<Services, "accessResets" | "api">) {
    this.services = services;
  }

  /** Listens for chats that open or close, and for anything new in them. */
  public readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  };

  /** A number that changes whenever anything in the chats does. */
  public readonly getVersion = () => this.version;

  /** Lets chats open, until the returned function closes them all. */
  public start() {
    const unregister = this.services.accessResets.register(() => {
      this.changedAt = Date.now();
      this.closeAll();
    });

    this.started = true;

    return () => {
      unregister();
      this.closeAll();
      this.started = false;
    };
  }

  public get(fleetId: string): ChatClient | null {
    return this.chats.get(fleetId)?.client ?? null;
  }

  /**
   * Has a chat open for each of these fleets, and for no other. `readAt` is
   * when the server said that the person can see them.
   */
  public follow(fleets: readonly ChatFleet[], readAt: number) {
    if (this.started && readAt >= this.changedAt) this.show(fleets);
  }

  private closeAll() {
    this.show([]);
  }

  private show(fleets: readonly ChatFleet[]) {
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
    const closed = [...previous.values()].filter((chat) => !kept.has(chat));

    for (const { client } of closed) client.close();

    if (closed.length > 0 || kept.size > previous.size) this.notify();
  }

  private readonly notify = () => {
    this.version += 1;

    for (const listener of this.listeners) listener();
  };

  private openChat(fleet: ChatFleet): OpenChat {
    const { address, host, port, channels } = fleet;

    const client = new ChatClient({
      address,
      channels,
      open: openWebSocket,
      getCredential: async () => {
        if (isBlocked(address)) throw new Error(needsReload);

        return issueChatCredential(this.services.api, { host, port });
      },
    });

    client.subscribe(this.notify);
    client.start();

    return { server: serverOf(fleet), client };
  }
}

const sessions = new WeakMap<Services, FleetChats>();

/** The chats of these services, for the pages that open them and the menu. */
export function fleetChatsFor(services: Services) {
  const existing = sessions.get(services);

  if (existing !== undefined) return existing;

  const chats = new FleetChats(services);

  sessions.set(services, chats);

  return chats;
}
