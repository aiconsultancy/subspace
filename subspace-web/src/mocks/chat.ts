/** The fleets' IRC servers in mock mode and the demo, behind a WebSocket. */
import { ws } from "msw";

import { fillSampleChat } from "./chat-history.ts";
import { fleets } from "./fixtures/fleets.ts";
import { FakeIrcServer } from "./irc-server.ts";
import { onMockReset } from "./state.ts";

import type { RefuseMessage } from "./irc-server.ts";
import type { WebSocketClientConnectionProtocol } from "@mswjs/interceptors/WebSocket";

const servers = new Map<string, FakeIrcServer>();

/** A server with the fleet's channels open and its officers in them. */
function startServer({ name, agents, ...fleet }: (typeof fleets)[number]) {
  const server = new FakeIrcServer();
  const officers = agents.map(({ ircNick }) => ircNick ?? "").filter(Boolean);

  const channels = [
    fleet.starbaseChannel,
    fleet.commandChannel,
    ...fleet.ships.map(({ channel }) => channel),
  ].filter((channel) => channel !== null);

  for (const channel of channels)
    server.openChannel(channel, `${name}: work in progress`, officers);

  // Unit tests, which leave this unset, say what they need themselves.
  if (import.meta.env.MOCK_API) fillSampleChat(server, channels);

  return server;
}

/** Plays the servers that a browser can reach; any other is a real one. */
function reset() {
  for (const fleet of fleets) {
    const { host, websocketUrl } = fleet.irc;

    if (host === null || websocketUrl === null) continue;

    servers.set(host, startServer(fleet));
  }
}

reset();

onMockReset(reset);

/** A fleet's IRC server; undefined for a host that is none. */
export const chatServer = (host: string) => servers.get(host);

/** Connects the page's end of a WebSocket to the fleet's server it names. */
export function playChat(
  client: WebSocketClientConnectionProtocol,
  refuse?: RefuseMessage,
) {
  const connection = chatServer(client.url.hostname)?.connect((line) => {
    client.send(line);
  }, refuse);

  if (connection === undefined) {
    client.close();

    return;
  }

  client.addEventListener("message", ({ data }) => {
    if (typeof data === "string") connection.receive(data);
  });
  client.addEventListener("close", connection.close);
}

const link = ws.link(/^wss:\/\/[^/]+\.chat\.example\.test\/irc$/u);

export const chatSockets = link.addEventListener("connection", ({ client }) => {
  playChat(client);
});
