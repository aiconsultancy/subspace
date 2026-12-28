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

const started: ChildProcess[] = [];

/** Starts the script, and tells where it listens. */
async function serve(...flags: readonly string[]) {
  const child = spawn(
    process.execPath,
    [
      "scripts/serve-mock-api.ts",
      "--port=0",
      `--fleet-irc-port=${ircPort}`,
      `--fleet-api-url=${fleetApiUrl}`,
      ...flags,
    ],
    { cwd: projectRoot, stdio: ["ignore", "pipe", "inherit"] },
  );

  started.push(child);

  const [line] = (await once(createInterface(child.stdout), "line")) as [
    string,
  ];

  return /http:\/\/\S+:\d+/u.exec(line)?.[0] ?? "";
}

let readOnly = "";

async function send(origin: string, path: string, init?: RequestInit) {
  return fetch(`${origin}/api/v1${path}`, {
    ...init,
    headers: { Authorization: "Bearer mock-admin" },
  });
}

async function list(path: string) {
  const response = await send(readOnly, path);

  return (await response.json()) as Listed;
}

describe("the served mock API", () => {
  beforeAll(async () => {
    readOnly = await serve("--read-only");
  }, 60_000);

  afterAll(() => {
    for (const child of started) child.kill();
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

  it("answers search as mock mode does in the browser", async () => {
    const response = await send(
      readOnly,
      "/search?q=principles&types=documents",
    );

    await expect(response.json()).resolves.toMatchObject({
      documents: { items: [{ title: "Launch principles" }] },
    });
  });

  it("refuses writes with --read-only", async () => {
    const response = await send(readOnly, "/issues", { method: "POST" });

    expect(response.status).toBe(409);
  });

  it("makes up no password for the server named, which would not know it", async () => {
    const response = await send(await serve(), "/me/irc-credential", {
      method: "POST",
      body: JSON.stringify({ host: "127.0.0.1" }),
    });

    expect(response.status).toBe(404);
  }, 60_000);
});
