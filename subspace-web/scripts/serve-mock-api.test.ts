import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { projectRoot } from "./conventions/shared.ts";

import type { ChildProcess } from "node:child_process";

interface Listed {
  readonly items: readonly Readonly<Record<string, unknown>>[];
}

const ircPort = 16_999;
const fleetApiUrl = "http://127.0.0.1:9";

const located = {
  name: "Example fleet",
  fleetApiUrl,
  ircHost: "127.0.0.1",
  ircPort,
  ircTls: false,
  irc: { host: "127.0.0.1", port: ircPort, tls: false, websocketUrl: null },
};

const unlocated = {
  name: "Training fleet",
  ircHost: null,
  irc: { host: null, port: null, tls: null, websocketUrl: null },
};

let server: ChildProcess;
let origin = "";

async function send(path: string, method = "GET") {
  return fetch(`${origin}/api/v1${path}`, {
    method,
    headers: { Authorization: "Bearer mock-admin" },
  });
}

async function list(path: string) {
  const response = await send(path);

  return (await response.json()) as Listed;
}

describe("the served mock API", () => {
  beforeAll(async () => {
    const child = spawn(
      process.execPath,
      [
        "scripts/serve-mock-api.ts",
        "--port=0",
        "--read-only",
        `--fleet-irc-port=${ircPort}`,
        `--fleet-api-url=${fleetApiUrl}`,
      ],
      { cwd: projectRoot, stdio: ["ignore", "pipe", "inherit"] },
    );

    server = child;

    const [line] = (await once(createInterface(child.stdout), "line")) as [
      string,
    ];

    origin = /http:\/\/\S+:\d+/u.exec(line)?.[0] ?? "";
  }, 60_000);

  afterAll(() => {
    server.kill();
  });

  it("puts the Example fleet on the servers named, wherever it is listed", async () => {
    const fleets = await list("/fleets");
    const initiatives = await list("/me/initiatives");

    expect(fleets.items).toContainEqual(expect.objectContaining(located));
    expect(initiatives.items).toContainEqual(
      expect.objectContaining({ fleet: expect.objectContaining(located) }),
    );
  });

  it("gives no other fleet an IRC server, as the sample chat is only in the browser", async () => {
    const { items } = await list("/fleets");

    expect(items).toContainEqual(expect.objectContaining(unlocated));
  });

  it("refuses writes with --read-only", async () => {
    const response = await send("/issues", "POST");

    expect(response.status).toBe(409);
  });
});
