import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync, sign } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, test } from "node:test";
import { createServer as createTlsServer } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { SECRET, wrap } from "../bin/subspace_irc.mjs";

const SCRIPT = fileURLToPath(new URL("../bin/subspace_irc.mjs", import.meta.url));
const runFile = promisify(execFile);
const ACCOUNT = "example-person";
const DISPLAY_NAME = "Example Person";
const PASSWORD = "sirc1.fixturefixturefixturefixture";
const FLEET = {
  id: "00000000-0000-4000-8000-000000000001",
  slug: "example-fleet",
  name: "Example Fleet",
  starbaseChannel: "#example-fleet-starbase",
  commandChannel: "#example-fleet-command",
  ships: [{ id: "00000000-0000-4000-8000-000000000002", name: "Ouzel", channel: "#example-fleet-ouzel" }],
  agents: [
    { rank: "rearAdmiral", ircNick: "example-fleet-atlas", shipId: null, available: true },
    { userId:"captain", shipChannel:"#example-fleet-ouzel", rank: "captain", ircNick: "example-fleet-ouzel", shipId: "00000000-0000-4000-8000-000000000002", available: true },
  ],
};
const SECOND_FLEET = {
  id: "00000000-0000-4000-8000-000000000011", slug: "second-fleet", name: "Second Fleet",
  ships: [{ id: "00000000-0000-4000-8000-000000000012", name: "Wren", channel: "#second-fleet-wren" }],
  agents: [{ userId: "second-captain", shipChannel: "#second-fleet-wren", rank: "captain", ircNick: "second-fleet-wren",
    shipId: "00000000-0000-4000-8000-000000000012", available: true }],
};
const THIRD_FLEET_ID = "00000000-0000-4000-8000-000000000021";
const WREN = SECOND_FLEET.ships[0].channel;
const TWO_FLEETS = { channels: "#two-fleets", fleet: FLEET, effectiveFleetIds: [FLEET.id, SECOND_FLEET.id] };
const STARBASE = FLEET.starbaseChannel;
const OUZEL = FLEET.ships[0].channel;
const OFFICER = FLEET.agents[1].ircNick;
const ATLAS = FLEET.agents[0].ircNick;
const DEFAULT_CAPS = "sasl=PLAIN message-tags server-time batch echo-message account-tag "
  + "draft/multiline=max-bytes=4096,max-lines=100 draft/chathistory";
const NO_MULTILINE = "sasl=PLAIN message-tags batch echo-message";
const AS_AGENT = ["--as", "Model 1", "--for", "George"];
const MARKER = "[on behalf of George (Model 1)] ";
const QUESTION = "Ouzel, please take NAV-12.";
const TENANT = "00000000-0000-4000-8000-000000000003";
const SCOPE = "api://00000000-0000-4000-8000-000000000004/API.Access";
const ACCESS_TOKEN = [
  { alg: "RS256" },
  { exp: Math.floor(Date.now() / 1000) + 3600 },
].map(part => Buffer.from(JSON.stringify(part)).toString("base64url")).concat("fixture").join(".");
const AUTH = `Bearer ${ACCESS_TOKEN}`;

async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(resolve);
  }));
  return server.address().port;
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "subspace-irc-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !name.startsWith("SUBSPACE_") && !/proxy/i.test(name)));
  const bin = join(home, "bin");
  await mkdir(bin);
  if (process.platform === "win32") {
    await writeFile(join(bin, "az.cmd"), `@echo ${ACCESS_TOKEN}\r\n`);
  } else {
    await writeFile(join(bin, "az"), `#!/bin/sh\nprintf '%s\\n' '${ACCESS_TOKEN}'\n`, { mode: 0o700 });
  }
  env.PATH = [bin, env.PATH].filter(Boolean).join(delimiter);
  env.SUBSPACE_HOME = home;
  return {
    home,
    async run(args, { script = SCRIPT, nodeArgs = [], ...options } = {}) {
      try {
        const output = await runFile(process.execPath, [...nodeArgs, script, ...args], {
          // A silent IRC server alone takes 20 seconds to time out, before allowing for process startup.
          cwd: home, timeout: 60_000, ...options, env: { ...env, ...options.env },
        });
        return { ...output, code: 0 };
      } catch (error) {
        if (typeof error.code !== "number") throw error;
        return { stdout: error.stdout, stderr: error.stderr, code: error.code };
      }
    },
  };
}

async function hosted(t, { home }, {
  irc = { host: "irc.example.com", port: 6697, tls: false },
  credentialStatus = 200, settings = join(home, "agent.json"), signIn = "entra", signedIn = true, extraFleets = [],
  extraInitiatives = [], fleets = {}, malformedMe = false, issue,
} = {}) {
  const requests = [];
  const fleet = structuredClone({ ...FLEET, irc });
  const channelStatus = { shipId: fleet.ships[0].id, freshness: "current" };
  const server = createHttpServer(async (request, response) => {
    let chunks = "";
    for await (const chunk of request) chunks += chunk;
    const body = chunks ? JSON.parse(chunks) : null;
    const auth = request.headers.authorization;
    const path = request.url;
    requests.push({ path, body, auth });
    let payload;
    let status = 200;
    if (path === "/config.json") {
      payload = {
        version: 1, pairing: false,
        providers: [{ kind: "entra", tenantId: TENANT, scope: SCOPE, clientId: TENANT },
          { kind: "workos", clientId: "client_EXAMPLE", apiHostname: null }],
      };
    } else if (signIn === "dev" && path === "/api/v1/auth/dev/token") {
      payload = { accessToken: ACCESS_TOKEN };
    } else if (!signedIn || auth !== AUTH) {
      status = 401;
      payload = { detail: "fixture sign-in required" };
    } else if (path === "/api/v1/me/initiatives") {
      payload = { items: [
        { name: "One", channels: "", fleet },
        { name: "Two", channels: `#example-notes, ${STARBASE}`, fleet },
        { name: "No fleet", channels: "#elsewhere", fleet: null },
        ...extraFleets.map(fleet => ({ fleet })),
        ...extraInitiatives,
      ] };
    } else if (path === "/api/v1/fleets/" + fleet.id + "/channel-statuses") {
      payload = { items: [channelStatus] };
    } else if (path.startsWith("/api/v1/fleets/")) {
      const reference = decodeURIComponent(path.slice("/api/v1/fleets/".length));
      const record = fleets[reference] ?? Object.values(fleets).find(fleet => fleet.slug === reference);
      status = typeof record === "number" ? record : record ? 200 : 404;
      payload = status === 200 ? record : { detail: "fixture refusal" };
    } else if (path === "/api/v1/issues/NAV-12") {
      payload = issue;
    } else if (path === "/api/v1/me/irc-credential") {
      status = credentialStatus;
      payload = status === 200 ? { account: ACCOUNT, password: PASSWORD } : { detail: "fixture refusal" };
    } else {
      payload = { userId: "operator", kind: "human", displayName: DISPLAY_NAME, username: ACCOUNT, email: "person@example.com" };
    }
    response.writeHead(status, { "Content-Type": "application/json" });
    response.end(malformedMe && path === "/api/v1/me" ? "malformed fixture" : JSON.stringify(payload));
  });
  const url = `http://127.0.0.1:${await listen(t, server)}`;
  if (settings) {
    await writeFile(settings, JSON.stringify({
      api_url: url, identity_provider: signIn, workos_client_id: "client_EXAMPLE",
      entra_tenant_id: TENANT, entra_scope: SCOPE,
    }));
  }
  return { url, requests, fleet, channelStatus };
}

function ircLine(line) {
  const [head, ...trailing] = line.split(" :");
  const parts = head.split(" ");
  const tags = {};
  if (parts[0].startsWith("@")) {
    for (const tag of parts.shift().slice(1).split(";")) {
      const [key, value] = tag.split(/=(.*)/s);
      tags[key] = value;
    }
  }
  const command = parts.shift();
  if (trailing.length) parts.push(trailing.join(" :"));
  return { tags, command, params: parts };
}

class FixtureIrc extends EventEmitter {
  received = [];
  count = 0;
  connections = 0;

  constructor(options) {
    super();
    this.options = options;
    this.history = [...(options.history ?? [])];
  }

  accept(socket) {
    this.connections++;
    this.emit("connection");
    this.socket = socket;
    socket.on("error", () => {});
    socket.on("close", () => clearInterval(this.chatter));
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk;
      let newline;
      while (!socket.writableEnded && (newline = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 2);
        this.received.push(line);
        this.receive(ircLine(line));
      }
    });
  }

  receive({ tags, command, params }) {
    if (this.silent) return;
    if (command === this.options.dropOn) return this.drop();
    const endsMessage = command === "BATCH" && params[0].startsWith("-") || command === "PRIVMSG" && !this.batch;
    if (endsMessage && this.options.afterMessage === "drop") return this.drop();
    if (endsMessage && this.options.afterMessage === "silent") {
      this.silent = true;
      return;
    }
    if (command === "CAP" && params[0] === "LS") {
      this.send(`:srv CAP * LS :${this.options.caps ?? DEFAULT_CAPS}`);
    } else if (command === "CAP" && params[0] === "REQ") {
      this.send(`:srv CAP * ACK :${params.at(-1)}`);
    } else if (command === "AUTHENTICATE" && params[0] === "PLAIN") {
      this.send("AUTHENTICATE +");
    } else if (command === "AUTHENTICATE") {
      this.sasl = Buffer.from(params[0], "base64").toString().split("\0");
      const ok = this.sasl.join("\0") === [ACCOUNT, ACCOUNT, PASSWORD].join("\0");
      this.send(ok ? ":srv 903 * :ok" : ":srv 904 * :failed");
    } else if (command === "CAP" && params[0] === "END") {
      this.send(`:srv 001 ${ACCOUNT} :Welcome`);
    } else if (command === "JOIN") {
      this.options.onJoin?.();
      this.send(`:${ACCOUNT}!u@h JOIN ${params[0]}`);
      this.send(`:srv 366 ${ACCOUNT} ${params[0]} :End of NAMES list`);
    } else if (command === "PING") {
      this.send(`:srv PONG srv :${params.at(-1)}`);
    } else if (command === "BATCH" && params[0].startsWith("+")) {
      this.batch = { tags, target: params[2], lines: [] };
    } else if (command === "BATCH") {
      const batch = this.batch;
      this.batch = null;
      this.echo(batch);
    } else if (command === "PRIVMSG" && this.batch) {
      this.batch.lines.push({ tags, part: params[1] });
    } else if (command === "PRIVMSG") {
      this.echo({ tags, target: params[0], lines: [{ tags, part: params[1] }] });
    } else if (command === "CHATHISTORY") {
      if (this.options.onHistory) this.options.onHistory(this, params);
      else this.replay(params);
    }
  }

  send(line) {
    this.socket.write(`${line}\r\n`);
  }

  drop() {
    this.socket.end();
  }

  deliver(message) {
    this.history.push(message);
    this.send(this.messageLine(message));
  }

  messageLine({ msgid, nick, target, text, reply, progress, command = "PRIVMSG" }, batch = "") {
    let tags = `@msgid=${msgid};account=${nick};time=2026-01-01T00:00:00.000Z${batch}`;
    if (reply) tags += `;+draft/reply=${reply}`;
    if (progress) tags += `;+stargate/progress=${progress}`;
    return `${tags} :${nick}!u@h ${command} ${target} :${text}`;
  }

  echo({ tags, target, lines }) {
    const msgid = `fixture${++this.count}`;
    const reply = tags["+draft/reply"] ?? "";
    const text = lines.map(({ tags, part }, index) => {
      return (index && !("draft/multiline-concat" in tags) ? "\n" : "") + part;
    }).join("");
    const message = { msgid, nick: ACCOUNT, target, text, reply };
    if (lines.length > 1) {
      const replyTag = reply ? `;+draft/reply=${reply}` : "";
      this.send(`@msgid=${msgid};account=${ACCOUNT}${replyTag} :${ACCOUNT}!u@h BATCH +e draft/multiline ${target}`);
      for (const { tags, part } of lines) {
        const concat = "draft/multiline-concat" in tags ? ";draft/multiline-concat" : "";
        this.send(`@batch=e${concat} :${ACCOUNT}!u@h PRIVMSG ${target} :${part}`);
      }
      this.send(":srv BATCH -e");
    } else {
      this.send(this.messageLine(message));
    }
    this.history.push(message);
    if (this.options.onMessage?.(this, message) === "drop") this.drop();
  }

  replay([mode, target, anchor, count]) {
    const index = this.history.findIndex(({ msgid }) => `msgid=${msgid}` === anchor);
    const messages = mode === "AFTER"
      ? (index < 0 ? [] : this.history.slice(index + 1, index + 1 + Number(count)))
      : this.history.slice(-Number(count));
    this.send(`:srv BATCH +h chathistory ${target}`);
    for (const message of messages) {
      const { msgid, nick, text } = message;
      if (text.includes("\n")) {
        this.send(`@batch=h;msgid=${msgid};account=${nick} :${nick}!u@h BATCH +m draft/multiline ${target}`);
        for (const part of text.split("\n")) this.send(`@batch=m :${nick}!u@h PRIVMSG ${target} :${part}`);
        this.send(":srv BATCH -m");
      } else {
        this.send(this.messageLine({ ...message, target }, ";batch=h"));
      }
    }
    this.send(":srv BATCH -h");
  }
}

async function irc(t, { credentials, ...options } = {}) {
  const fixture = new FixtureIrc(options);
  const server = credentials
    ? createTlsServer(credentials, socket => fixture.accept(socket))
    : createNetServer(socket => fixture.accept(socket));
  fixture.address = { host: "127.0.0.1", port: await listen(t, server), tls: Boolean(credentials) };
  return fixture;
}

async function scenario(t, workspace, options) {
  const server = await irc(t, options);
  const api = await hosted(t, workspace, { irc: server.address });
  return { server, api };
}

// The fixture accepts a connection in its own event-loop turn, which can arrive
// after the spawned CLI has exited, so wait for the recorded count before a test
// reads it.
async function connected(fixture) {
  const signal = AbortSignal.timeout(5_000);
  while (fixture.connections < 1) {
    try {
      await once(fixture, "connection", { signal });
    } catch (error) {
      if (error.name !== "AbortError") throw error;
      break;
    }
  }
  assert.equal(fixture.connections, 1);
}

function said(result) {
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

function refused(result, pattern, code = 1) {
  assert.equal(result.code, code, result.stderr);
  assert.match(result.stderr, pattern);
}

function hasCredential({ requests }) {
  return requests.some(({ path }) => path === "/api/v1/me/irc-credential");
}

function question(msgid = "q1") {
  return { msgid, nick: ACCOUNT, target: OUZEL, text: "question" };
}

function reply(msgid, text) {
  return { msgid, nick: OFFICER, target: OUZEL, text, reply: "q1" };
}

// Generate a short-lived self-signed certificate using only Node built-ins.
function tlsCredentials() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  function der(tag, ...parts) {
    const contents = Buffer.concat(parts);
    const length = contents.length;
    const encoded = length < 128 ? [length] : length < 256 ? [0x81, length] : [0x82, length >> 8, length & 255];
    return Buffer.concat([Buffer.from([tag, ...encoded]), contents]);
  }
  const oid = hex => der(0x06, Buffer.from(hex, "hex"));
  const sequence = (...parts) => der(0x30, ...parts);
  const bytes = (...contents) => Buffer.from(contents);
  const name = sequence(der(0x31, sequence(oid("550403"), der(0x0c, Buffer.from("127.0.0.1")))));
  const timestamp = offset => Buffer.from(new Date(Date.now() + offset).toISOString()
    .replace(/[-:]|\.\d{3}/g, "").replace("T", "").slice(2));
  const algorithm = sequence(oid("2a864886f70d01010b"), der(0x05));
  const san = sequence(oid("551d11"), der(0x04, sequence(der(0x87, bytes(127, 0, 0, 1)))));
  const tbs = sequence(
    der(0xa0, der(0x02, bytes(2))), der(0x02, bytes(1)), algorithm, name,
    sequence(der(0x17, timestamp(-60_000)), der(0x17, timestamp(60 * 60_000))), name,
    publicKey.export({ type: "spki", format: "der" }), der(0xa3, sequence(san)),
  );
  const cert = sequence(tbs, algorithm, der(0x03, bytes(0), sign("sha256", tbs, privateKey)));
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }),
    cert: ["-----BEGIN CERTIFICATE-----", ...cert.toString("base64").match(/.{1,64}/g),
      "-----END CERTIFICATE-----", ""].join("\n"),
  };
}

describe("Subspace IRC helper", { concurrency: 6 }, () => {
  test("guarded handovers check the assignment after JOIN and report only exact account echoes", async t => {
    const workspace = await fixture(t);
    const issue = {
      id: "issue", identifier: "NAV-12", version: 5, assignee: { userId: "captain" },
      type: "issue", blocked: false, state: { type: "started" }, archivedAt: null,
    };
    let change = () => {};
    const server = await irc(t, { onJoin() { change(); } });
    const api = await hosted(t, workspace, {
      issue, irc: server.address, extraInitiatives: [{ fleet: null, effectiveFleetIds: [SECOND_FLEET.id] }],
      fleets: { [SECOND_FLEET.id]: 503 },
    });
    const handover = {
      userId: "operator", actor: DISPLAY_NAME, issueId: issue.id, issue: issue.identifier, handoverVersion: 5,
      assigneeId: "captain", nick: OFFICER, shipId: FLEET.ships[0].id, server: server.address, origin: api.url,
      message: `[on behalf of ${DISPLAY_NAME} (Model 1)] ${QUESTION}`,
    };
    const route = [OUZEL, "--fleet", FLEET.id, "--handover", JSON.stringify(handover)];
    const say = ["say", ...route, "--as", "Model 1", "--for", DISPLAY_NAME, QUESTION];
    const observed = async () => JSON.parse(said(await workspace.run(["history", ...route]))).observed;
    server.history.push({ ...question("wrong"), nick: OFFICER, text: handover.message });
    server.history.push({ ...question("quote"), text: "quote " + handover.message });
    assert.equal(await observed(), false);
    const wrongIdentity = JSON.stringify({ ...handover, userId: "another" });
    refused(await workspace.run(["history", OUZEL, "--fleet", FLEET.id, "--handover", wrongIdentity]), /account changed/);
    for (const [object, key, value, reason] of [
      [issue.assignee, "userId", "other", /assignment changed/],
      [issue, "archivedAt", "2026-04-04", /assignment changed/],
      [api.fleet.agents[1], "available", false, /recipient, ship or server changed/],
      [api.fleet.agents[1], "shipChannel", "#other", /recipient, ship or server changed/],
      [api.fleet.ships[0], "channel", "#other", /recipient, ship or server changed/],
      [api.fleet.irc, "host", "elsewhere.example.com", /recipient, ship or server changed/],
      [api.channelStatus, "freshness", "stale", /no longer current/],
    ]) {
      const before = object[key];
      change = () => { object[key] = value; };
      refused(await workspace.run(say), reason, 4);
      assert.equal(server.received.some(line => line.startsWith("PRIVMSG")), false);
      object[key] = before;
    }
    change = () => {};
    said(await workspace.run(say));
    assert.equal(await observed(), true);
  });

  test("lists channels once per API fleet with who answers", async t => {
    const workspace = await fixture(t);
    const api = await hosted(t, workspace);
    const output = said(await workspace.run(["channels"]));
    assert.match(output, /You are Example Person, IRC account example-person\./);
    assert.equal(output.split("Example Fleet (fleet example-fleet) on irc.example.com:6697").length, 2);
    assert.match(output, /#example-fleet-starbase  Starbase: people and the rear admiral, example-fleet-atlas,/);
    assert.match(output, /#example-fleet-ouzel     Ship Ouzel: captain example-fleet-ouzel answers every message/);
    assert.match(output, /#example-notes/);
    assert.doesNotMatch(output, /#elsewhere/);
    const authenticated = api.requests.filter(({ path }) => path.startsWith("/api/v1/"));
    assert.deepEqual(authenticated.map(({ path }) => path), ["/api/v1/me", "/api/v1/me/initiatives"]);
    assert.ok(authenticated.every(({ auth }) => auth === AUTH));
  });

  test("runs through a symlink and uses the API for development sign-in away from the tunnel", async t => {
    const workspace = await fixture(t);
    const script = join(workspace.home, "linked-irc.mjs");
    try {
      await symlink(SCRIPT, script);
    } catch (error) {
      if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
      t.skip("Creating symlinks requires elevated permissions on this Windows host.");
      return;
    }
    const api = await hosted(t, workspace, { signIn: "dev" });
    assert.match(said(await workspace.run(["channels"], { script })), /You are Example Person/);
    assert.deepEqual(api.requests.map(({ path }) => path),
      ["/api/v1/auth/dev/token", "/api/v1/me", "/api/v1/me/initiatives"]);
  });

  test("reports a malformed API response distinctly from an HTTP status or connection failure", async t => {
    const workspace = await fixture(t);
    await hosted(t, workspace, { malformedMe: true });
    refused(await workspace.run(["channels"]), /Could not read the Subspace API response for \/me/);
  });

  test("signs in with an API credential for the connected server and posts one attributed threaded message", async t => {
    const workspace = await fixture(t);
    const { api, server } = await scenario(t, workspace);
    const text = `${QUESTION}\n\nThen tell me what blocks it.`;
    const output = said(await workspace.run(["say", OUZEL, "--as", "Claude Opus 5.5", "--for", "George",
      "--reply-to", "root1", text]));
    await connected(server);
    assert.deepEqual(api.requests.find(({ path }) => path.endsWith("/irc-credential")), {
      path: "/api/v1/me/irc-credential", body: { host: server.address.host, port: server.address.port }, auth: AUTH,
    });
    assert.deepEqual(server.sasl, [ACCOUNT, ACCOUNT, PASSWORD]);
    const posted = server.history.at(-1);
    assert.equal(posted.text, `[on behalf of George (Claude Opus 5.5)] ${text}`);
    assert.equal(posted.reply, "root1");
    assert.ok(server.received.includes(`@+draft/reply=root1 BATCH +say draft/multiline ${OUZEL}`));
    assert.equal(output.trim(), `sent message to ${OUZEL} as ${ACCOUNT}, marked `
      + "[on behalf of George (Claude Opus 5.5)] [id fixture1]");
    assert.ok(!output.includes(PASSWORD));
  });

  test("wraps a paragraph inside one message and attributes each line without multiline", async t => {
    const workspace = await fixture(t);
    const words = Array.from({ length: 120 }, (_, index) => `word${index}`).join(" ");
    const { server: multiline } = await scenario(t, workspace);
    said(await workspace.run(["say", OUZEL, ...AS_AGENT, words]));
    assert.equal(multiline.history.at(-1).text, MARKER + words);
    assert.ok(multiline.received.some(line => line.startsWith("@batch=say;draft/multiline-concat PRIVMSG")));

    const { server } = await scenario(t, workspace, { caps: NO_MULTILINE });
    const output = said(await workspace.run(["say", OUZEL, ...AS_AGENT, words]));
    const lines = server.received.filter(line => line.startsWith("PRIVMSG"));
    assert.ok(lines.length > 1);
    assert.ok(lines.every(line => line.includes(`:${MARKER}`) && Buffer.byteLength(line) <= 400));
    assert.ok(output.includes(`sent ${lines.length} lines`));
  });

  test("say waits for progress and replies in its thread and ignores own and unrelated messages", async t => {
    const workspace = await fixture(t);
    await scenario(t, workspace, { onMessage(server, posted) {
      if (posted.nick !== ACCOUNT) return;
      server.deliver({ ...question("other"), text: "the person typing in the desktop", reply: posted.msgid });
      server.deliver({ ...reply("elsewhere", "an unrelated message"), nick: ATLAS, reply: "" });
      server.deliver({ ...reply("p1", "Looking at NAV-12"), command: "NOTICE", progress: "working", reply: posted.msgid });
      server.deliver({ ...reply("r1", "On it."), reply: posted.msgid });
    } });
    const output = said(await workspace.run(["say", OUZEL, ...AS_AGENT, "--wait", "5", QUESTION]));
    assert.ok(output.includes(`... ${OFFICER} is working (working): Looking at NAV-12`));
    assert.ok(output.includes(`<${OFFICER}> On it.  [id r1, reply to fixture1]`));
    assert.doesNotMatch(output, /the person typing|unrelated/);
    assert.ok(output.includes(`To wait for the next reply: wait '${OUZEL}' --thread fixture1 --after r1`));
  });

  test("wait finds a reply in history and times out cleanly otherwise", async t => {
    const workspace = await fixture(t);
    await scenario(t, workspace, { history: [question(), reply("r1", "answer")] });
    const output = said(await workspace.run(["wait", OUZEL, "--thread", "q1"]));
    assert.ok(output.includes(`<${OFFICER}> answer  [id r1, reply to q1]`));

    await scenario(t, workspace, { history: [question()] });
    const result = await workspace.run(["wait", OUZEL, "--thread", "q1", "--timeout", "1"]);
    refused(result, /no reply within 1 seconds/);
    assert.equal(result.stdout, "");
  });

  test("wait requires both the thread and sender when given both", async t => {
    const workspace = await fixture(t);
    const history = [question(), { ...reply("a1", "atlas in the thread"), nick: ATLAS },
      { ...reply("o1", "ouzel elsewhere"), reply: "" }];
    const args = ["wait", OUZEL, "--thread", "q1", "--from", OFFICER];
    await scenario(t, workspace, { history });
    const result = await workspace.run([...args, "--timeout", "1"]);
    refused(result, /no reply within 1 seconds/);
    assert.equal(result.stdout, "");

    history.push(reply("o2", "ouzel in the thread"));
    await scenario(t, workspace, { history });
    const output = said(await workspace.run([...args, "--timeout", "5"]));
    assert.match(output, /ouzel in the thread/);
    assert.doesNotMatch(output, /atlas in the thread|ouzel elsewhere/);
  });

  test("wait keeps one deadline while history stalls amid other traffic", async t => {
    const workspace = await fixture(t);
    let historyStarted;
    let disconnected;
    await scenario(t, workspace, { onHistory(server) {
      historyStarted = performance.now();
      disconnected = new Promise(resolve => server.socket.once("close", () => resolve(performance.now())));
      let index = 0;
      server.chatter = setInterval(() => {
        server.send(`@msgid=c${index} :someone!u@h PRIVMSG #elsewhere :busy ${index++}`);
      }, 10);
    } });
    const result = await workspace.run(["wait", OUZEL, "--thread", "q1", "--timeout", "1"]);
    refused(result, /no reply within 1 seconds/);
    assert.ok(historyStarted !== undefined);
    assert.ok((await disconnected) - historyStarted < 3_000);
    assert.doesNotMatch(result.stdout, /busy/);
  });

  test("wait after an ID catches up with the next reply, including a sender-only wait", async t => {
    const workspace = await fixture(t);
    const history = [question(), reply("r1", "on it")];
    const args = ["wait", OUZEL, "--thread", "q1"];
    await scenario(t, workspace, { history });
    const output = said(await workspace.run(args));
    assert.match(output, /on it/);
    assert.ok(output.includes(`To wait for the next reply: wait '${OUZEL}' --thread q1 --after r1`));

    await scenario(t, workspace, { history });
    const old = await workspace.run([...args, "--after", "r1", "--timeout", "1"]);
    assert.equal(old.code, 1);
    assert.ok(old.stderr.includes(`Keep waiting with: wait '${OUZEL}' --thread q1 --after r1`));
    assert.equal(old.stdout, "");

    history.push(reply("r2", "done, see NAV-12"));
    for (const filter of [["--thread", "q1"], ["--from", OFFICER]]) {
      await scenario(t, workspace, { history });
      const output = said(await workspace.run(["wait", OUZEL, ...filter, "--after", "r1"]));
      assert.match(output, /done, see NAV-12/);
      assert.doesNotMatch(output, /on it/);
      assert.match(output, /--after r2/);
    }

    await scenario(t, workspace, { history });
    const fresh = await workspace.run(["wait", OUZEL, "--from", OFFICER, "--timeout", "1"]);
    assert.equal(fresh.code, 1);
    assert.ok(fresh.stderr.includes(`Keep waiting with: wait '${OUZEL}' --from ${OFFICER} --after r2`));
    assert.equal(fresh.stdout, "");

    const { api, server } = await scenario(t, workspace);
    refused(await workspace.run([...args, "--after", "not an id"]), /take a message ID/);
    assert.equal(server.connections, 0);
    assert.deepEqual(api.requests, []);
  });

  test("say reports post uncertainty on a disconnect or timeout after writing", async t => {
    const say = ["say", OUZEL, ...AS_AGENT, QUESTION];
    const confirm = "The message was sent [id fixture1]; do not send it again. Keep waiting with:";
    await Promise.all(["drop", "silent"].map(async afterMessage => {
      const workspace = await fixture(t);
      await scenario(t, workspace, { afterMessage });
      const result = await workspace.run(say);
      refused(result, /may have been posted/, 3);
      assert.ok(result.stderr.includes(`history '${OUZEL}' --limit 10`));
      assert.doesNotMatch(result.stdout, /sent message/);
    }));

    const workspace = await fixture(t);
    await scenario(t, workspace, { onMessage: () => "drop" });
    const echoed = await workspace.run(say);
    assert.equal(echoed.code, 3);
    assert.ok(echoed.stderr.includes(`${confirm} wait '${OUZEL}' --thread fixture1 --after fixture1`));

    await scenario(t, workspace, { onMessage(server) { setTimeout(() => server.drop(), 300); } });
    const later = await workspace.run([...say, "--wait", "5"]);
    assert.equal(later.code, 3);
    assert.ok(later.stdout.includes(`sent message to ${OUZEL}`));
    assert.ok(later.stderr.includes(confirm));

    await scenario(t, workspace, { dropOn: "JOIN" });
    const before = await workspace.run(say);
    refused(before, /the IRC server closed the connection/);
    assert.doesNotMatch(before.stderr, /may have been posted/);
  });

  test("history only prints the requested channel's own batch", async t => {
    const workspace = await fixture(t);
    await scenario(t, workspace, { onHistory(server) {
      for (const line of [
        "@msgid=live0 :someone!u@h PRIVMSG #elsewhere :before the batch",
        `:srv BATCH +h chathistory ${STARBASE}`,
        `@batch=h;msgid=m1;account=${ATLAS} :${ATLAS}!u@h PRIVMSG ${STARBASE} :history one`,
        "@msgid=live1 :someone!u@h PRIVMSG #elsewhere :live elsewhere",
        "@msgid=live2;account=someone :someone!u@h BATCH +l draft/multiline #elsewhere",
        "@batch=l :someone!u@h PRIVMSG #elsewhere :live multiline one",
        "@batch=l :someone!u@h PRIVMSG #elsewhere :live multiline two",
        ":someone!u@h BATCH -l",
        `@msgid=live3 :someone!u@h PRIVMSG ${STARBASE} :live here, not history`,
        `@batch=h;msgid=m2;account=${ATLAS} :${ATLAS}!u@h BATCH +m draft/multiline ${STARBASE}`,
        `@batch=m :${ATLAS}!u@h PRIVMSG ${STARBASE} :history two`,
        `@batch=m :${ATLAS}!u@h PRIVMSG ${STARBASE} :and its second line`,
        "@batch=h :srv BATCH -m",
        ":srv BATCH -h",
      ]) server.send(line);
    } });
    const output = said(await workspace.run(["history", STARBASE]));
    assert.equal(output, `<${ATLAS}> history one  [id m1]\n<${ATLAS}> history two\n    and its second line  [id m2]\n`);
  });

  test("preserves UTF-8, long words, links, indentation and paragraph breaks", async t => {
    const workspace = await fixture(t);
    const url = `https://example.com/${"a".repeat(60)}/${"b".repeat(500)}?q=1`;
    const text = `First paragraph with  two spaces and a link ${url} after it.\n\n\n`
      + `    indented, with é and ✓ and 🚀 ${"ü".repeat(250)} end\nlast line`;
    for (const line of text.split("\n")) {
      for (const limit of [5, 100, 333]) {
        const pieces = wrap(line, limit);
        assert.equal(pieces.join(""), line);
        assert.ok(pieces.every(piece => Buffer.byteLength(piece) <= limit));
      }
    }

    const { server: multiline } = await scenario(t, workspace);
    said(await workspace.run(["say", OUZEL, ...AS_AGENT, `\n${text}\n\n`]));
    assert.equal(multiline.history.at(-1).text, MARKER + text);
    const sent = multiline.received.filter(line => line.includes(" PRIVMSG ")).map(line => line.slice(line.indexOf(" ") + 1));
    assert.ok(sent.every(line => Buffer.byteLength(line) <= 400));

    const { server } = await scenario(t, workspace, { caps: NO_MULTILINE });
    const output = said(await workspace.run(["say", OUZEL, ...AS_AGENT, text]));
    const texts = server.history.map(({ text }) => text);
    assert.ok(texts.every(posted => posted.startsWith(MARKER)));
    const joined = texts.map(posted => posted.slice(MARKER.length)).join("");
    assert.ok(joined.includes(url));
    assert.ok(joined.includes("ü".repeat(250)));
    assert.ok(output.includes(`sent ${texts.length} lines`));
    assert.match(output, /\[ids fixture1, fixture2,/);
  });

  test("never reaches a loopback API through a proxy", async t => {
    const workspace = await fixture(t);
    const api = await hosted(t, workspace);
    const proxy = "http://127.0.0.1:9";
    const output = said(await workspace.run(["channels"], {
      env: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy, http_proxy: proxy, NODE_USE_ENV_PROXY: "1" },
    }));
    assert.match(output, /You are Example Person/);
    assert.ok(api.requests.length > 0);
    const apiRequests = api.requests.filter(({ path }) => path !== "/config.json");
    assert.ok(apiRequests.length > 0 && apiRequests.every(({ path }) => path.startsWith("/api/v1/")));
  });

  test("deployment repository settings bind its commands and appear in WorkOS sign-in guidance", async t => {
    const workspace = await fixture(t);
    const repository = join(workspace.home, "example-deployment");
    const kit = join(repository, "agent-kit");
    const settings = join(kit, "agent.json");
    await mkdir(join(repository, ".git"), { recursive: true });
    await mkdir(kit);
    const other = await hosted(t, workspace, { signIn: "workos", signedIn: false });
    const server = await irc(t);
    const api = await hosted(t, workspace, { settings, irc: server.address });
    const output = said(await workspace.run(["--config", settings, "channels"]));
    assert.match(output, /Example Fleet \(fleet example-fleet\)/);
    assert.ok(api.requests.length > 0);
    const requestCount = api.requests.filter(({ path }) => path !== "/config.json").length;

    const unbound = await workspace.run(["history", OUZEL], { cwd: kit });
    refused(unbound, /deployment with its own sign-in settings/);
    assert.ok(unbound.stderr.includes(`--config ${settings}`));
    assert.equal(api.requests.filter(({ path }) => path !== "/config.json").length, requestCount);
    assert.ok(other.requests.every(({ path, auth }) => path === "/config.json" && auth === undefined));
    assert.equal(server.connections, 0);

    await hosted(t, workspace, { settings, signIn: "workos", signedIn: false });
    const signedOut = await workspace.run(["history", OUZEL, "--config", settings], { cwd: kit });
    assert.equal(signedOut.code, 1);
    assert.ok(signedOut.stderr.includes(`subspace_token.mjs --config ${settings} --login`), signedOut.stderr);
  });

  test("history assembles multiline, skips HistServ and filters a thread", async t => {
    const workspace = await fixture(t);
    const history = [
      { msgid: "j1", nick: "HistServ", target: STARBASE, text: "someone joined" },
      { msgid: "m1", nick: ATLAS, target: STARBASE, text: "line one\nline two" },
      { msgid: "m2", nick: ACCOUNT, target: STARBASE, text: "thanks", reply: "m1" },
      { msgid: "m3", nick: ACCOUNT, target: STARBASE, text: "something else" },
    ];
    await scenario(t, workspace, { history });
    const output = said(await workspace.run(["history", STARBASE, "--limit", "10"]));
    assert.ok(output.includes(`<${ATLAS}> line one\n    line two  [id m1]`));
    assert.match(output, /thanks  \[id m2, reply to m1\]/);
    assert.doesNotMatch(output, /someone joined/);

    await scenario(t, workspace, { history });
    const threaded = said(await workspace.run(["history", STARBASE, "--thread", "m1"]));
    assert.match(threaded, /thanks/);
    assert.doesNotMatch(threaded, /something else/);
  });

  test("refuses signed-out accounts, unregistered IRC servers and invalid posts before SASL", async t => {
    const workspace = await fixture(t);
    await hosted(t, workspace, { signIn: "workos", signedIn: false });
    const unauthenticated = await workspace.run(["history", OUZEL]);
    refused(unauthenticated, /WorkOS session unavailable/);
    assert.match(unauthenticated.stderr, /subspace_token\.mjs --login/);

    const missing = await irc(t);
    const missingApi = await hosted(t, workspace, { irc: missing.address, credentialStatus: 404 });
    const absent = await workspace.run(["history", OUZEL]);
    assert.equal(absent.code, 1);
    assert.ok(absent.stderr.includes(`issues no IRC sign-in for ${missing.address.host}:${missing.address.port}`));
    await connected(missing);
    assert.deepEqual(missing.received, []);
    assert.ok(hasCredential(missingApi));

    const { api, server } = await scenario(t, workspace);
    refused(await workspace.run(["say", OUZEL, ...AS_AGENT, "here is the key -----BEGIN " + "OPENSSH PRIVATE KEY----- abc"]),
      /looks like it contains a key or token/);
    refused(await workspace.run(["say", OUZEL, "--for", "George", "hello"]), /requires --as/, 2);
    assert.equal(server.connections, 0);
    assert.ok(api.requests.every(({ path, auth }) => path === "/config.json" && auth === undefined));
  });

  test("requests no credential for a non-loopback plaintext peer", async t => {
    const workspace = await fixture(t);
    const { api, server } = await scenario(t, workspace);
    const peer = new URL("./plaintext-peer.mjs", import.meta.url);
    peer.searchParams.set("port", server.address.port);
    refused(await workspace.run(["history", OUZEL], { nodeArgs: ["--import", peer.href] }),
      /an IRC sign-in is sent only over TLS/);
    await connected(server);
    assert.deepEqual(server.received, []);
    assert.equal(hasCredential(api), false);
  });

  test("requests no credential before checking the TLS certificate", async t => {
    const workspace = await fixture(t);
    const { api, server } = await scenario(t, workspace, { credentials: tlsCredentials() });
    refused(await workspace.run(["history", OUZEL], { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } }),
      /the IRC server's certificate could not be verified/);
    assert.equal(server.connections, 0);
    assert.equal(hasCredential(api), false);
  });

  test("guards both IRC password shapes without matching incidental text", () => {
    for (const password of [PASSWORD, "sirc2.fixturefixturefixturefixture.boundtoadevice"]) {
      assert.match(`my password is ${password}`, SECRET);
    }
    assert.doesNotMatch("see sirc2.md and sirc3.fixturefixturefixture", SECRET);
  });

  test("uses a development fleet's saved account, password, channels and name", async t => {
    const workspace = await fixture(t);
    const { home } = workspace;
    const server = await irc(t);
    const target = join(home, "targets", "example-fleet");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "summary.env"), `SUBSPACE_ADMIN_ACCOUNT=${ACCOUNT}\n`
      + `SUBSPACE_CHANNELS=${STARBASE} ${OUZEL}\nSUBSPACE_IRC_PORT=${server.address.port}\n`);
    await writeFile(join(target, "irc.password"), `${PASSWORD}\n`);
    await writeFile(join(home, "agents.env"), "SUBSPACE_TARGET=example-fleet\nSUBSPACE_HUMAN_NAME=George\n");
    assert.equal(said(await workspace.run(["channels"])), `${STARBASE}\n${OUZEL}\n`);
    said(await workspace.run(["say", STARBASE, "--as", "Model 1", "hello"]));
    await connected(server);
    assert.deepEqual(server.sasl, [ACCOUNT, ACCOUNT, PASSWORD]);
    assert.equal(server.history.at(-1).text, MARKER + "hello");
  });

  test("development uses a shared IRC server's saved password and CA", async t => {
    const workspace = await fixture(t);
    const { home } = workspace;
    const credentials = tlsCredentials();
    const server = await irc(t, { credentials });
    const fleet = join(home, "targets", "example-fleet");
    const shared = join(home, "targets", "shared-irc");
    await mkdir(fleet, { recursive: true });
    await mkdir(shared, { recursive: true });
    await writeFile(join(fleet, "summary.env"), `SUBSPACE_ADMIN_ACCOUNT=${ACCOUNT}\nSUBSPACE_IRC_MODE=remote\n`
      + `SUBSPACE_IRC_HOST=${server.address.host}\nSUBSPACE_IRC_PORT=${server.address.port}\nSUBSPACE_IRC_TLS=1\n`);
    await writeFile(join(fleet, "irc-target"), "shared-irc\n");
    await writeFile(join(shared, "summary.env"), `SUBSPACE_IRC_HOST=${server.address.host}\n`);
    await writeFile(join(shared, `${ACCOUNT}.password`), `${PASSWORD}\n`);
    await writeFile(join(shared, "ca.pem"), credentials.cert);
    said(await workspace.run(["--target", "example-fleet", "say", STARBASE, ...AS_AGENT, "hello over TLS"]));
    assert.deepEqual(server.sasl, [ACCOUNT, ACCOUNT, PASSWORD]);
    assert.equal(server.history.at(-1).text, MARKER + "hello over TLS");

    await writeFile(join(shared, "summary.env"), "SUBSPACE_IRC_HOST=other.example.com\n");
    refused(await workspace.run(["--target", "example-fleet", "history", STARBASE]),
      /this fleet's IRC server is not managed by the installer/);
    await connected(server);
  });

  test("discovers Entra when given an API URL and sign-in override, and ignores unset placeholders", async t => {
    const workspace = await fixture(t);
    const defaultApi = await hosted(t, workspace);
    const selected = await hosted(t, workspace, { settings: null });
    const output = said(await workspace.run(["--api-url", `${selected.url}/api`, "channels", "--sign-in", "entra"]));
    assert.match(output, /You are Example Person/);
    const discovery = selected.requests.filter(({ path }) => path === "/config.json");
    assert.equal(discovery.length, 1);
    assert.equal(discovery[0].auth, undefined);
    assert.equal(defaultApi.requests.length, 0);
    assert.ok(selected.requests.some(({ path, auth }) => path === "/api/v1/me" && auth === AUTH));

    const placeholders = ["--api-url", "${user_config.api_url}", "--sign-in", "${user_config.sign_in}"];
    assert.match(said(await workspace.run([...placeholders, "channels"])), /You are Example Person/);
    assert.ok(defaultApi.requests.some(({ path, auth }) => path === "/api/v1/me/initiatives" && auth === AUTH));
  });

  test("disambiguates channels on multiple IRC servers with --fleet", async t => {
    const workspace = await fixture(t);
    const server = await irc(t);
    const api = await hosted(t, workspace, {
      irc: server.address,
      extraFleets: [{
        ...FLEET, id: "00000000-0000-4000-8000-000000000005", slug: "another-fleet",
        irc: { host: "irc.example.com", port: 6697, tls: true },
      }],
    });
    refused(await workspace.run(["history", OUZEL]), /pass --fleet with the fleet's slug/);
    assert.equal(server.connections, 0);
    assert.equal(hasCredential(api), false);
    said(await workspace.run(["--fleet", "EXAMPLE-FLEET", "history", OUZEL]));
    await connected(server);
    assert.equal(hasCredential(api), true);
  });

  test("keeps the explicit fleet shell-quoted in history and wait follow-ups", async t => {
    const workspace = await fixture(t);
    const other = await irc(t);
    const slug = "fixture's-fleet";
    const selected = [OUZEL, "--fleet", slug];
    const hint = `'${OUZEL}' --fleet 'fixture'\\''s-fleet'`;
    async function setup(options) {
      const server = await irc(t, options);
      await hosted(t, workspace, {
        irc: other.address,
        extraFleets: [{ ...FLEET, id: THIRD_FLEET_ID, slug, irc: server.address }],
      });
    }

    await setup({ afterMessage: "drop" });
    const uncertain = await workspace.run(["say", ...selected, ...AS_AGENT, QUESTION]);
    refused(uncertain, /may have been posted/, 3);
    assert.ok(uncertain.stderr.includes(`history ${hint} --limit 10`));

    await setup({ onMessage(server, posted) {
      server.deliver({ ...reply("r1", "On it."), reply: posted.msgid });
    } });
    const posted = said(await workspace.run(["say", ...selected, ...AS_AGENT, "--wait", "5", QUESTION]));
    assert.ok(posted.includes(`wait ${hint} --thread fixture1 --after r1`));

    await setup({ history: [question(), reply("r1", "On it.")] });
    const waited = said(await workspace.run(["wait", ...selected, "--thread", "q1"]));
    assert.ok(waited.includes(`wait ${hint} --thread q1 --after r1`));
    assert.equal(other.connections, 0);
  });

  test("lists and reads an initiative's second fleet, reading only the fleets it names", async t => {
    const workspace = await fixture(t);
    const first = await irc(t);
    const second = await irc(t, { history: [{ ...question(), target: WREN }] });
    const api = await hosted(t, workspace, {
      irc: first.address, extraInitiatives: [TWO_FLEETS],
      fleets: { [SECOND_FLEET.id]: { ...SECOND_FLEET, irc: second.address } },
    });
    assert.match(said(await workspace.run(["channels"])), /\(fleet example-fleet\)[^]*\(fleet second-fleet\)[^]*#second-fleet-wren/);
    assert.deepEqual(api.requests.map(({ path }) => path).filter(path => path.startsWith("/api/v1/fleets")),
      [`/api/v1/fleets/${SECOND_FLEET.id}`]);
    assert.match(said(await workspace.run(["history", WREN])), /question/);
    said(await workspace.run(["history", "#unlisted", "--fleet", "second-fleet"]));
    assert.equal(second.connections, 2);
    assert.equal(first.connections, 0);
  });

  test("stops before IRC when a fleet cannot be read, as its channel could go to another fleet", async t => {
    const workspace = await fixture(t);
    const server = await irc(t);
    const api = await hosted(t, workspace, {
      irc: server.address, extraInitiatives: [TWO_FLEETS], fleets: { [SECOND_FLEET.id]: 503 },
    });
    for (const command of [["channels"], ["history", WREN], ["say", WREN, ...AS_AGENT, QUESTION],
      ["history", WREN, "--fleet", SECOND_FLEET.id]]) {
      refused(await workspace.run(command),
        new RegExp(`the Subspace API answered HTTP 503 for the fleet ${SECOND_FLEET.id}\\.`));
    }
    assert.equal(server.connections, 0);
    assert.equal(hasCredential(api), false);
  });

  test("routes an explicit fleet by ID or slug without looking up other effective fleets", async t => {
    const workspace = await fixture(t);
    const server = await irc(t, { history: [{ ...question(), target: WREN }] });
    const api = await hosted(t, workspace, {
      extraInitiatives: [{ fleet: null, effectiveFleetIds: [SECOND_FLEET.id, THIRD_FLEET_ID] }],
      fleets: {
        [SECOND_FLEET.id]: { ...SECOND_FLEET, irc: server.address },
        [THIRD_FLEET_ID]: 503,
        "outside-fleet": { ...SECOND_FLEET, id: "00000000-0000-4000-8000-000000000031",
          slug: "outside-fleet", irc: server.address },
      },
    });
    for (const selector of ["outside-fleet", "unknown-fleet"]) {
      refused(await workspace.run(["history", WREN, "--fleet", selector]), /none of your initiatives has the fleet/);
    }
    assert.equal(server.connections, 0);
    assert.equal(hasCredential(api), false);
    for (const selector of [SECOND_FLEET.id, SECOND_FLEET.slug.toUpperCase()]) {
      assert.match(said(await workspace.run(["history", WREN, "--fleet", selector])), /question/);
    }
    assert.equal(server.connections, 2);
    assert.deepEqual(api.requests.map(({ path }) => path).filter(path => path.startsWith("/api/v1/fleets/")),
      ["outside-fleet", "unknown-fleet", SECOND_FLEET.id, SECOND_FLEET.slug].map(id => `/api/v1/fleets/${id}`));
  });

  test("asks for --fleet when an initiative's channel has no fleet of its own and the servers differ", async t => {
    const workspace = await fixture(t);
    const server = await irc(t);
    const planning = { channels: "#planning", fleet: null, effectiveFleetIds: [SECOND_FLEET.id, FLEET.id] };
    for (const irc of [server.address, { host: "irc.example.com", port: 6697, tls: true }]) {
      await hosted(t, workspace, {
        irc: server.address, extraInitiatives: [planning], fleets: { [SECOND_FLEET.id]: { ...SECOND_FLEET, irc } },
      });
      const result = await workspace.run(["say", "#planning", ...AS_AGENT, QUESTION]);
      if (irc === server.address) said(result);
      else refused(result, /pass --fleet with the fleet's slug/);
    }
    assert.equal(server.connections, 1);
  });

  test("guarded handovers read a second fleet again after JOIN", async t => {
    const workspace = await fixture(t);
    const record = structuredClone(SECOND_FLEET);
    const [ship] = record.ships;
    const [captain] = record.agents;
    let change = () => {};
    const server = await irc(t, { onJoin() { change(); } });
    record.irc = server.address;
    const initiative = { fleet: null, effectiveFleetIds: [record.id, THIRD_FLEET_ID] };
    const api = await hosted(t, workspace, {
      extraInitiatives: [initiative], fleets: { [record.id]: record, [THIRD_FLEET_ID]: 503 },
    });
    const handover = {
      userId: "operator", actor: DISPLAY_NAME, issueId: "issue", issue: "NAV-12", handoverVersion: 5,
      assigneeId: captain.userId, nick: captain.ircNick, shipId: ship.id, server: server.address, origin: api.url,
      message: QUESTION,
    };
    const args = ["history", WREN, "--fleet", record.id, "--handover", JSON.stringify(handover)];
    assert.deepEqual(JSON.parse(said(await workspace.run(args))), { observed: false });
    change = () => { captain.available = false; };
    refused(await workspace.run(args), /recipient, ship or server changed/);
    // The guard compares the recorded channel, never the standard name that stands in for one.
    captain.available = true;
    change = () => { ship.channel = null; };
    refused(await workspace.run(args), /recipient, ship or server changed/);
    ship.channel = WREN;
    change = () => { initiative.effectiveFleetIds = [THIRD_FLEET_ID]; };
    refused(await workspace.run(args), /recipient, ship or server changed/);
  });
});
