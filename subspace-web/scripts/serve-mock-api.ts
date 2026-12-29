/**
 * Serves the mock API over HTTP on this machine only, so that another client,
 * such as the desktop app, can run against the web app's sample data. The
 * handlers are the ones mock mode uses; what is written lasts until the
 * server stops, unless `--read-only` refuses it as the demo does.
 *
 * Usage: node scripts/serve-mock-api.ts [--port 3000] [--read-only]
 *        [--fleet-irc-port <port>] [--fleet-api-url <address>]
 *
 * `--port 0` takes any free port. The log line gives the address in use.
 * `--fleet-irc-port` says the Example fleet's channels are on an IRC server
 * on this machine, and `--fleet-api-url` where its Stargate Fleet API is.
 */
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";

import { createServer as createVite, isRunnableDevEnvironment } from "vite";

import { projectRoot } from "./conventions/shared.ts";

import type { IncomingMessage, ServerResponse } from "node:http";

/** The parts of `src/mocks/` this uses, which Vite loads with their aliases. */
interface MockApi {
  readonly respond: (
    request: Request,
    options: { readonly readOnly: boolean },
  ) => Promise<Response>;
}

interface MockClock {
  readonly startClock: (start: string) => void;
  readonly sampleTime: string;
}

interface IrcServer {
  readonly host: string;
  readonly port: number;
  readonly tls: boolean;
  readonly websocketUrl: null;
}

interface MockFleets {
  readonly exampleFleet: object;
  readonly ircFields: (irc: IrcServer) => object;
  readonly removeIrcServers: () => void;
}

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "3000" },
    "read-only": { type: "boolean", default: false },
    "fleet-irc-port": { type: "string" },
    "fleet-api-url": { type: "string" },
  },
});

const readOnly = values["read-only"];

// Vite only loads the modules here, so the app's build plugins stay out.
const vite = await createVite({
  configFile: false,
  root: projectRoot,
  appType: "custom",
  logLevel: "warn",
  resolve: { alias: { "@": join(projectRoot, "src") } },
  optimizeDeps: { noDiscovery: true },
  server: { middlewareMode: true, hmr: false, ws: false },
});

const { ssr } = vite.environments;

if (!isRunnableDevEnvironment(ssr)) throw new Error("Vite cannot run modules.");

const clock = await ssr.runner.import<MockClock>("/src/mocks/clock.ts");

clock.startClock(clock.sampleTime);

const { exampleFleet, ircFields, removeIrcServers } =
  await ssr.runner.import<MockFleets>("/src/mocks/fixtures/fleets.ts");

// The sample chat runs in the browser, where no other client reaches it.
removeIrcServers();

const fleetIrcPort = values["fleet-irc-port"];

if (fleetIrcPort !== undefined)
  Object.assign(
    exampleFleet,
    ircFields({
      host: "127.0.0.1",
      port: Number(fleetIrcPort),
      tls: false,
      websocketUrl: null,
    }),
  );

const fleetApiUrl = values["fleet-api-url"];

if (fleetApiUrl !== undefined) Object.assign(exampleFleet, { fleetApiUrl });

const { respond } = await ssr.runner.import<MockApi>("/src/mocks/respond.ts");

const server = createServer((incoming, outgoing) => {
  void serve(incoming, outgoing);
});

/** Where the server listens; the port is its own choice with `--port 0`. */
function origin() {
  const address = server.address();

  if (address === null || typeof address === "string")
    throw new Error("The mock API is not listening on a port.");

  return `http://127.0.0.1:${address.port}`;
}

function toRequest(incoming: IncomingMessage, signal: AbortSignal) {
  const method = incoming.method ?? "GET";
  const headers = new Headers();

  for (const [name, value] of Object.entries(incoming.headers))
    if (value !== undefined) headers.set(name, String(value));

  return new Request(new URL(incoming.url ?? "/", origin()), {
    method,
    headers,
    signal,
    ...(method !== "GET" &&
      method !== "HEAD" && { body: Readable.toWeb(incoming), duplex: "half" }),
  });
}

async function answer(incoming: IncomingMessage, outgoing: ServerResponse) {
  const closed = new AbortController();

  outgoing.on("close", () => {
    closed.abort();
  });

  const response = await respond(toRequest(incoming, closed.signal), {
    readOnly,
  });

  outgoing.writeHead(
    response.status || 502,
    Object.fromEntries(response.headers),
  );

  if (response.body) await pipeline(response.body, outgoing);
  else outgoing.end();
}

async function serve(incoming: IncomingMessage, outgoing: ServerResponse) {
  try {
    await answer(incoming, outgoing);
  } catch (error) {
    // A client that leaves its live stream ends the answer early.
    if (outgoing.destroyed) return;

    console.error(error);
    outgoing.writeHead(500).end();
  }
}

server.listen(Number(values.port), "127.0.0.1", () => {
  console.log(`Mock API at ${origin()}${readOnly ? ", read-only" : ""}`);
});
