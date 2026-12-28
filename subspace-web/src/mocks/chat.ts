/** The fleets' IRC servers in mock mode, behind MSW's WebSocket. */
import { ws } from "msw";

import { fillSampleChat } from "./chat-history.ts";
import { exampleFleet, fleets } from "./fixtures/fleets.ts";
import { FakeIrcServer } from "./irc-server.ts";
import { onMockReset } from "./state.ts";

const servers = new Map<string, FakeIrcServer>();

/** A server with the fleet's channels open and its officers in them. */
function startServer({ name, agents, ...fleet }: (typeof fleets)[number]) {
  const server = new FakeIrcServer();
  const officers = agents.map(({ ircNick }) => ircNick ?? "").filter(Boolean);

  const channels = [
    fleet.starbaseChannel,
    fleet.commandChannel,
    ...fleet.ships.map(({ channel }) => channel),
  ];

  for (const channel of channels)
    if (channel !== null)
      server.openChannel(channel, `${name}: work in progress`, officers);

  return server;
}

/** Plays the servers that a browser can reach; any other is a real one. */
function reset() {
  for (const fleet of fleets) {
    const { host, websocketUrl } = fleet.irc;

    if (host === null || websocketUrl === null) continue;

    const server = startServer(fleet);

    servers.set(host, server);

    // Unit tests, which leave this unset, say what they need themselves.
    if (import.meta.env.MOCK_API && fleet === exampleFleet)
      fillSampleChat(server);
  }
}

reset();

onMockReset(reset);

/** A fleet's IRC server; undefined for a host that is none. */
export const chatServer = (host: string) => servers.get(host);

const link = ws.link(/^wss:\/\/[^/]+\.chat\.example\.test\/irc$/u);

export const chatSockets = link.addEventListener("connection", ({ client }) => {
  const connection = chatServer(new URL(client.url).hostname)?.connect(
    (line) => {
      client.send(line);
    },
  );

  if (connection === undefined) {
    client.close();

    return;
  }

  client.addEventListener("message", ({ data }) => {
    if (typeof data === "string") connection.receive(data);
  });
  client.addEventListener("close", connection.close);
});
