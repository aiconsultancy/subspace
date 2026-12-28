#!/usr/bin/env node
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { connect, isIP } from "node:net";
import { dirname, join } from "node:path";
import { connect as connectTls } from "node:tls";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  HOME, TokenError, accessToken, apiRequest, deploymentKey, installedTarget, isConfigured, isFile,
  loadSettings, readEnv, settingValue, signInHint, usesInstalledFleet,
} from "./subspace_token.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
const LINE_BYTES = 400;
const TIMEOUT = 20_000;
const SETTLE = 3_000; // gather lines sent straight after the first answer
const HANDOVER_REFUSED = 4; // positive confirmation the guarded send stopped before PRIVMSG
const POSTED = 3; // the message was, or may have been, posted before a failure
const CAPS = ["message-tags", "server-time", "batch", "echo-message", "account-tag",
  "draft/multiline", "draft/chathistory", "chathistory"];
const MSGID = /^[A-Za-z0-9_.:+/=-]{1,128}$/;
const JOIN_ERRORS = new Set(["403", "405", "471", "473", "474", "475", "477", "489"]);
export const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsirc[12]\.[A-Za-z0-9_-]{16,}|\bsenr1\.[A-Za-z0-9_.-]{16,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.|\b(?:ghp|gho|ghs|ghu|github_pat)_[A-Za-z0-9_]{20,}|\bsk-[A-Za-z0-9_-]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}/;

class CommandError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

function fail(message) {
  throw new CommandError(message);
}

function fold(name) {
  // Match Unicode case folding, including expansions, without the context-sensitive lowercasing of whole words.
  return name.replace(/[^\x00-\x7f]/gu, character => {
    if (character === "ı") return character;
    if (character === "ẞ") return "ss";
    return character.toUpperCase().toLowerCase().replaceAll("ς", "σ");
  }).toLowerCase();
}

class Development {
  hint = "Is the tunnel running? ./install.sh tunnel --background";

  constructor(name) {
    const agents = readEnv(join(HOME, "agents.env"));
    const target = installedTarget(name);
    const summary = readEnv(join(target, "summary.env"));

    this.account = summary.SUBSPACE_ADMIN_ACCOUNT;
    this.passwordFile = join(target, "irc.password");
    let ca;
    if (summary.SUBSPACE_IRC_MODE === "remote") {
      const shared = join(target, "irc-target");
      const ircDir = isFile(shared) && join(HOME, "targets", readFileSync(shared, "utf8").trim());
      // The saved password and CA only apply to the shared server the fleet currently uses.
      if (!ircDir || readEnv(join(ircDir, "summary.env")).SUBSPACE_IRC_HOST !== summary.SUBSPACE_IRC_HOST) {
        fail("this fleet's IRC server is not managed by the installer, so there is no saved password for it "
          + "here. Use the desktop app for IRC, or a hosted API's sign-in (agent-skills/README.md).");
      }
      this.passwordFile = join(ircDir, `${this.account}.password`);
      const caFile = join(ircDir, "ca.pem");
      if (isFile(caFile)) ca = caFile;
    }
    if (!isFile(this.passwordFile)) fail(`no IRC password file at ${this.passwordFile}.`);
    this.server = {
      host: summary.SUBSPACE_IRC_HOST ?? "127.0.0.1",
      port: Number(summary.SUBSPACE_IRC_PORT ?? 6667),
      tls: summary.SUBSPACE_IRC_TLS === "1",
      ca,
    };
    this.channels = summary.SUBSPACE_CHANNELS ?? "";
    this.human = agents.SUBSPACE_HUMAN_NAME || this.account;
  }

  listChannels() {
    console.log(this.channels.trim().split(/\s+/).join("\n"));
  }

  serverFor() {
    return this.server;
  }

  login() {
    return [this.account, readFileSync(this.passwordFile, "utf8").trim()];
  }

  defaultHuman() {
    return this.human;
  }
}

// A ship may have no channel on record. Its channel is then named after its acting captain's nick.
function shipChannel(fleet, ship) {
  if (ship.channel) return ship.channel;
  const captain = fleet.agents?.find(agent =>
    agent.rank === "captain" && agent.shipId === ship.id && agent.available !== false);
  return captain?.ircNick ? `#${captain.ircNick}` : null;
}

function fleetChannels({ fleet, extra }) {
  const ships = (fleet.ships ?? []).map(ship => shipChannel(fleet, ship));
  return [fleet.starbaseChannel, fleet.commandChannel, ...ships, ...extra].filter(Boolean);
}

function fleetServer(fleet) {
  const host = fleet.irc?.host || fleet.ircHost;
  const port = fleet.irc?.port || fleet.ircPort;
  const tls = Boolean(fleet.irc?.tls ?? fleet.ircTls);
  return host && port ? { host, port, tls } : null;
}

class Hosted {
  hint = "Check your connection to the private network the fleet is on.";
  fleetEntries;

  constructor(settings) {
    this.settings = settings;
    this.human = readEnv(join(HOME, "agents.env")).SUBSPACE_HUMAN_NAME;
  }

  async api(method, path, body) {
    const token = await accessToken(this.settings);
    try {
      return await apiRequest(this.settings, method, path, { token, body });
    } catch (error) {
      if (error.status === 401) {
        const reason = this.settings.provider === "pairing" ? "the Subspace API rejected this device."
          : "you are not signed in to Subspace on this computer, or the session ended.";
        fail(`${reason} ${signInHint(this.settings)}`);
      }
      throw error;
    }
  }

  async fleets(refresh = false) {
    if (!refresh && this.fleetEntries) return this.fleetEntries;
    let items;
    try {
      ({ items = [] } = await this.api("GET", "/me/initiatives"));
    } catch (error) {
      if (error.status) fail(`the Subspace API answered HTTP ${error.status} for your initiatives.`);
      throw error;
    }

    // An initiative embeds only its own first fleet. The IDs name the others, and those it inherits.
    const assigned = items.map(({ fleet, fleetIds, effectiveFleetIds, channels }) =>
      ({ ids: effectiveFleetIds ?? fleetIds ?? (fleet ? [fleet.id] : []), channels }));
    const embedded = new Map(items.flatMap(({ fleet }) => fleet ? [[fleet.id, fleet]] : []));
    const ids = [...new Set(assigned.flatMap(({ ids }) => ids))];
    const fleets = await Promise.all(ids.map(id => embedded.get(id) ?? this.fleet(id)));
    const entries = new Map(fleets.filter(Boolean).map(fleet => [fleet.id, { fleet, extra: [] }]));
    for (const { ids: [primary], channels } of assigned) {
      // An initiative's own channels belong to its primary fleet alone, whose ID comes first.
      if (!entries.has(primary)) continue;
      const { extra } = entries.get(primary);
      for (const channel of channels?.match(/#[^\s,]+/g) ?? []) {
        if (!extra.map(fold).includes(fold(channel))) extra.push(channel);
      }
    }
    this.fleetEntries = [...entries.values()];
    return this.fleetEntries;
  }

  async fleet(id) {
    try {
      return await this.api("GET", `/fleets/${encodeURIComponent(id)}`);
    } catch (error) {
      if (!error.status) throw error;
      console.error(`subspace: the Subspace API answered HTTP ${error.status} for the fleet ${id}, so it is left out.`);
      return null;
    }
  }

  async listChannels() {
    try {
      const me = await this.api("GET", "/me");
      console.log(`You are ${me.displayName}, IRC account ${me.username || "(none yet)"}.`);
    } catch (error) {
      if (!error.status) throw error;
    }
    const fleets = await this.fleets();
    if (!fleets.length) console.log("None of your initiatives has a fleet you can read.");
    for (const { fleet, extra } of fleets) {
      const server = fleetServer(fleet);
      const where = server ? `${server.host}:${server.port}${server.tls ? ", TLS" : ""}` : "no IRC server recorded";
      console.log(`\n${fleet.name} (fleet ${fleet.slug}) on ${where}`);
      const agents = fleet.agents ?? [];
      const rows = [];
      if (fleet.starbaseChannel) {
        const admiral = agents.find(agent => agent.rank === "rearAdmiral" && agent.ircNick);
        const who = admiral ? `the rear admiral, ${admiral.ircNick},` : "the rear admiral";
        rows.push([fleet.starbaseChannel, `Starbase: people and ${who} who answers every message`]);
      }
      if (fleet.commandChannel) {
        rows.push([fleet.commandChannel, "Fleet command: officers coordinate; an officer answers only when named"]);
      }
      for (const ship of fleet.ships ?? []) {
        const channel = shipChannel(fleet, ship);
        if (!channel) continue;
        const captains = agents.filter(agent => agent.shipId === ship.id && agent.ircNick);
        const who = captains.map(agent => `captain ${agent.ircNick}${agent.available === false ? " (inactive)" : ""}`)
          .join(", ") || "its captain";
        rows.push([channel, `Ship ${ship.name}: ${who} answers every message`]);
      }
      for (const channel of extra) {
        if (!rows.some(([known]) => fold(known) === fold(channel))) {
          rows.push([channel, "initiative channel: agents answer only when named"]);
        }
      }
      const width = Math.max(0, ...rows.map(([channel]) => channel.length));
      for (const [channel, about] of rows) console.log(`  ${channel.padEnd(width)}  ${about}`);
    }
  }

  async serverFor(channel, fleet) {
    let entries = await this.fleets();
    if (fleet) {
      entries = entries.filter(({ fleet: entry }) => [entry.slug ?? "", entry.id].map(fold).includes(fold(fleet)));
      if (!entries.length) fail(`none of your initiatives has the fleet '${fleet}'. See: node ${SCRIPT} channels`);
    } else {
      const carrying = entries.filter(entry => fleetChannels(entry).map(fold).includes(fold(channel)));
      if (carrying.length) entries = carrying;
    }
    const servers = new Map();
    for (const entry of entries) {
      const server = fleetServer(entry.fleet);
      if (!server) continue;
      const key = JSON.stringify([fold(server.host), server.port, server.tls]);
      if (!servers.has(key)) servers.set(key, server);
    }
    if (!servers.size) fail(`no IRC server is recorded for ${channel} in your fleets. See: node ${SCRIPT} channels`);
    if (servers.size > 1) {
      fail(`${channel} could be on more than one of your fleets' IRC servers; pass --fleet with the fleet's slug.`);
    }
    return servers.values().next().value;
  }

  async login({ host, port }) {
    let issued;
    try {
      issued = await this.api("POST", "/me/irc-credential", { host, port });
    } catch (error) {
      if (!error.status) throw error;
      if (error.status === 404) {
        fail(`the Subspace API issues no IRC sign-in for ${host}:${port}: that IRC server `
          + "does not check sign-ins with this API. Use the desktop app, or ask an administrator.");
      }
      if (error.status === 409) fail("your Subspace account has no IRC account name yet. Ask an administrator.");
      fail(`the Subspace API refused an IRC sign-in (HTTP ${error.status}).`);
    }
    const { account, password } = issued ?? {};
    if (typeof account !== "string" || !/^[^\s:@!,*?]{1,64}$/u.test(account)
        || typeof password !== "string" || !password || /[\0\r\n]/.test(password)) {
      fail("the Subspace API returned an IRC sign-in this helper cannot use.");
    }
    return [account, password];
  }

  async defaultHuman() {
    if (this.human) return this.human;
    try {
      return (await this.api("GET", "/me")).displayName || "";
    } catch (error) {
      if (error.status) return "";
      throw error;
    }
  }
}

function repositorySettings() {
  let directory = process.cwd();
  while (!statSync(join(directory, ".git"), { throwIfNoEntry: false })) {
    const parent = dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
  const settings = join(directory, "agent-kit", "agent.json");
  return isFile(settings) ? settings : null;
}

async function connectionMode(options) {
  const { target, configFile, apiUrl, signIn } = options;
  const settings = configFile || apiUrl || signIn || isConfigured()
    ? await loadSettings({ configFile, apiUrl, signIn }) : null;
  const repository = configFile ? null : repositorySettings();
  if (repository && deploymentKey(await loadSettings({ configFile: repository })) !== deploymentKey(settings)) {
    const own = join(dirname(repository), "bin", "subspace_irc.mjs");
    const here = settings && !usesInstalledFleet(settings) ? settings.apiUrl : "development sign-in";
    fail(`this repository is a deployment with its own sign-in settings (${repository}), and this helper is `
      + `set up for ${here}. Use the repository's own: node ${own} --config ${repository} ...`);
  }
  return !settings || usesInstalledFleet(settings) ? new Development(target) : new Hosted(settings);
}

const TAG_ESCAPES = { ":": ";", s: " ", "\\": "\\", r: "\r", n: "\n" };

function partition(text, separator) {
  const index = text.indexOf(separator);
  return index < 0 ? [text, ""] : [text.slice(0, index), text.slice(index + separator.length)];
}

function parse(line) {
  const tags = Object.create(null);
  if (line.startsWith("@")) {
    let raw;
    [raw, line] = partition(line.slice(1), " ");
    for (const field of raw.split(";")) {
      const [key, value] = partition(field, "=");
      tags[key] = value.replace(/\\([\s\S]|$)/g, (_, character) => TAG_ESCAPES[character] ?? character);
    }
  }
  let source = "";
  if (line.startsWith(":")) [source, line] = partition(line.slice(1), " ");
  const [middle, trailing] = partition(line, " :");
  const [command = "", ...params] = middle.trim() ? middle.trim().split(/\s+/) : [];
  if (line.includes(" :")) params.push(trailing);
  return { tags, nick: source.split("!", 1)[0], command: command.toUpperCase(), params };
}

function messageOf(tags, nick, command, target, text) {
  return {
    time: tags.time ?? "", msgid: tags.msgid ?? "", nick, account: tags.account ?? "", command, target, text,
    reply: tags["+draft/reply"] || tags["+reply"] || "", progress: tags["+stargate/progress"] ?? "",
  };
}

class Assembler {
  batches = new Map();

  feed({ tags, nick, command, params }) {
    if (command === "BATCH" && params.length) {
      const [marker, type, target] = params;
      const ref = marker.slice(1);
      if (marker.startsWith("+") && type === "draft/multiline" && target !== undefined) {
        this.batches.set(ref, { tags, nick, target, lines: [], command: "PRIVMSG" });
      } else if (marker.startsWith("-") && this.batches.has(ref)) {
        const batch = this.batches.get(ref);
        this.batches.delete(ref);
        return messageOf(batch.tags, batch.nick, batch.command, batch.target, batch.lines.join("\n"));
      }
      return null;
    }
    if (!["PRIVMSG", "NOTICE"].includes(command) || params.length < 2) return null;
    const batch = this.batches.get(tags.batch);
    if (!batch) return messageOf(tags, nick, command, ...params);
    batch.command = command;
    if (batch.lines.length && "draft/multiline-concat" in tags) batch.lines[batch.lines.length - 1] += params[1];
    else batch.lines.push(params[1]);
    return null;
  }
}

function show(message) {
  const stamp = message.time.slice(0, 16).replace("T", " ");
  const text = message.text.replaceAll("\n", "\n    ");
  const about = [];
  if (message.msgid) about.push(`id ${message.msgid}`);
  if (message.reply) about.push(`reply to ${message.reply}`);
  const line = `${stamp} <${message.nick}> ${text}`.trim();
  console.log(about.length ? `${line}  [${about.join(", ")}]` : line);
}

class Lost extends Error {}
class Refused extends Error {}

class Irc {
  buffer = "";
  caps = new Map();
  pending = [];
  posted = null;
  watch = null;
  socketError;
  wake;

  async open({ host, port, tls, ca }) {
    const options = { host, port: Number(port) };
    this.socket = tls
      ? connectTls({
        ...options,
        servername: isIP(host) ? undefined : host,
        ca: ca ? readFileSync(ca) : undefined,
        rejectUnauthorized: true,
      })
      : connect(options);
    this.socket.setEncoding("utf8");
    this.socket.on("data", chunk => {
      this.buffer += chunk;
      this.wake?.();
    });
    this.socket.on("error", error => {
      this.socketError = error;
      this.wake?.();
    });
    this.socket.on("close", () => this.wake?.());
    await once(this.socket, tls ? "secureConnect" : "connect", { signal: AbortSignal.timeout(TIMEOUT) });
    const peer = this.socket.remoteAddress;
    if (!tls && peer !== "::1" && !(isIP(peer) === 4 && peer.startsWith("127."))) {
      fail(`${host}:${port} is not a TLS connection to this computer; an IRC sign-in is sent only over TLS.`);
    }
  }

  async register(mode, server) {
    // Request the credential only after the peer and, for TLS, its certificate have been verified.
    const [account, password] = await mode.login(server);
    this.account = this.nick = account;
    this.send("CAP LS 302");
    this.send(`NICK ${account}`);
    this.send(`USER ${account} 0 * :${account}`);
    const offered = new Map();
    let renamed = false;
    let acknowledged = false;
    while (true) {
      const { command, params } = await this.receive();
      if (command === "CAP" && params.length >= 3 && params[1] === "LS") {
        for (const item of params.at(-1).split(/\s+/)) offered.set(...partition(item, "="));
        if (params[2] !== "*") {
          if (!offered.has("sasl")) fail("the IRC server offers no SASL sign-in.");
          this.send(`CAP REQ :${["sasl", ...CAPS.filter(cap => offered.has(cap))].join(" ")}`);
        }
      } else if (command === "CAP" && params.length >= 3 && params[1] === "ACK") {
        for (const cap of params.at(-1).split(/\s+/)) this.caps.set(cap, offered.get(cap) ?? "");
        if (!acknowledged) {
          acknowledged = true;
          this.send("AUTHENTICATE PLAIN");
        }
      } else if (command === "CAP" && params[1] === "NAK") {
        fail("the IRC server refused the capabilities this helper asked for.");
      } else if (command === "AUTHENTICATE" && params.length === 1 && params[0] === "+") {
        const secret = Buffer.from(`${account}\0${account}\0${password}`).toString("base64");
        for (let start = 0; start < secret.length; start += 400) {
          this.send(`AUTHENTICATE ${secret.slice(start, start + 400)}`);
        }
        if (secret.length % 400 === 0) this.send("AUTHENTICATE +");
      } else if (command === "903") {
        this.send("CAP END");
      } else if (["902", "904", "905", "906"].includes(command)) {
        fail("IRC sign-in failed for your account.");
      } else if (command === "433" && !renamed) {
        // Another session holds the nick; the account still signs the messages.
        renamed = true;
        this.nick = `${account}-agent`;
        this.send(`NICK ${this.nick}`);
      } else if (["432", "433"].includes(command)) {
        fail("the IRC server refused this session's nick.");
      } else if (command === "001") {
        this.nick = params[0] ?? this.nick;
        return;
      }
    }
  }

  send(line) {
    this.socket.write(`${line}\r\n`);
  }

  async receive(deadline) {
    while (deadline === undefined || performance.now() < deadline) {
      if (this.pending.length) return this.pending.shift();
      const newline = this.buffer.indexOf("\n");
      if (newline >= 0) {
        const line = this.buffer.slice(0, newline).replace(/\r+$/, "");
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        const parsed = parse(line);
        if (parsed.command === "PING") {
          this.send(`PONG :${parsed.params.at(-1) ?? ""}`);
          continue;
        }
        if (parsed.command === "ERROR") {
          throw new Lost(`the IRC server closed the connection: ${parsed.params.at(-1) ?? ""}`);
        }
        return parsed;
      }
      if (this.socketError) throw this.socketError;
      if (this.socket.destroyed) throw new Lost("the IRC server closed the connection.");
      const wait = deadline === undefined ? TIMEOUT : Math.min(deadline - performance.now(), TIMEOUT);
      const ready = await new Promise(resolve => {
        const timer = setTimeout(() => resolve(false), wait);
        this.wake = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      this.wake = undefined;
      if (!ready && deadline === undefined) throw new Lost("the IRC server stopped answering.");
    }
    return null;
  }

  async sync(token, check, deadline) {
    this.send(`PING :${token}`);
    for (let parsed; (parsed = await this.receive(deadline));) {
      if (parsed.command === "PONG" && parsed.params.at(-1) === token) return true;
      check(parsed);
    }
    return false;
  }

  join(channel, deadline) {
    // An attached multiclient session may already have joined, so no reply is not an error.
    this.send(`JOIN ${channel}`);
    return this.sync("joined", ({ command, params }) => {
      if (JOIN_ERRORS.has(command) && params.length > 1 && fold(params[1]) === fold(channel)) {
        fail(`cannot join ${channel}: ${params.at(-1)}`);
      }
    }, deadline);
  }

  quit() {
    this.socket.end("QUIT :done\r\n", () => this.socket.destroy());
  }

  close() {
    if (this.socket && !this.socket.writableEnded) this.socket.destroy();
  }
}

export function wrap(line, limit) {
  // Prefer splitting before a space. Long words can split between UTF-8 characters.
  const pieces = [];
  while (Buffer.byteLength(line) > limit) {
    let size = 0;
    let fits = 0;
    for (const character of line) {
      size += Buffer.byteLength(character);
      if (size > limit) break;
      fits += character.length;
    }
    const space = line.lastIndexOf(" ", fits);
    const cut = space > 0 ? space : fits;
    pieces.push(line.slice(0, cut));
    line = line.slice(cut);
  }
  if (line) pieces.push(line);
  return pieces;
}

function multilineLimits(caps) {
  if (!caps.has("draft/multiline") || !caps.has("batch")) return null;
  const limits = new Map(caps.get("draft/multiline").split(",").filter(Boolean).map(item => partition(item, "=")));
  const bytes = limits.get("max-bytes") ?? "0";
  const lines = limits.get("max-lines") || "100";
  if (![bytes, lines].every(value => /^[+-]?\d+$/.test(value.trim()))) return null;
  return { bytes: Number(bytes), lines: Number(lines) };
}

function hasHistory(irc) {
  return irc.caps.has("batch") && (irc.caps.has("draft/chathistory") || irc.caps.has("chathistory"));
}

class Watch {
  seen = new Set();
  found = false;
  ids = [];

  constructor(irc, channel, threads, senders, anchor) {
    this.irc = irc;
    this.channel = channel;
    this.threads = threads;
    this.senders = senders;
    this.foldedSenders = senders.map(fold);
    this.anchor = anchor;
  }

  offer(message) {
    if (fold(message.target) !== fold(this.channel)) return false;
    if (message.msgid) {
      if (this.seen.has(message.msgid)) return false;
      this.seen.add(message.msgid);
      if (message.command === "PRIVMSG") this.anchor = message.msgid;
    }
    const { account, nick } = this.irc;
    if ([fold(account), fold(nick)].includes(fold(message.account || message.nick))) return false;
    if (this.foldedSenders.length && !this.foldedSenders.includes(fold(message.nick))) return false;
    if (this.threads.length && !this.threads.includes(message.reply)) return false;
    if (message.command === "NOTICE") {
      if (message.progress) console.log(`... ${message.nick} is working (${message.progress}): ${message.text}`);
      return false;
    }
    show(message);
    this.found = true;
    return true;
  }

  again() {
    return [`wait '${this.channel}'`, ...this.threads.map(id => `--thread ${id}`),
      ...this.senders.map(nick => `--from ${nick}`), this.anchor && `--after ${this.anchor}`].filter(Boolean).join(" ");
  }
}

async function awaitReply(irc, watch, deadline) {
  const assembler = new Assembler();
  if (watch.found) deadline = Math.min(deadline, performance.now() + SETTLE);
  for (let parsed; (parsed = await irc.receive(deadline));) {
    const message = assembler.feed(parsed);
    if (message && watch.offer(message)) deadline = Math.min(deadline, performance.now() + SETTLE);
  }
  return watch.found;
}

async function historyBatch(irc, channel, deadline) {
  const assembler = new Assembler();
  const inner = new Set();
  const messages = [];
  const later = [];
  let outer;
  try {
    for (let parsed; (parsed = await irc.receive(deadline));) {
      const { tags, command, params } = parsed;
      let ours = outer !== undefined && (tags.batch === outer || inner.has(tags.batch));
      if (command === "BATCH" && params.length) {
        const [marker, type, target] = params;
        const ref = marker.slice(1);
        if (outer === undefined && marker.startsWith("+") && type === "chathistory"
            && target !== undefined && fold(target) === fold(channel)) {
          outer = ref;
          continue;
        }
        if (outer !== undefined && marker === `-${outer}`) return messages;
        if (ours && marker.startsWith("+")) inner.add(ref);
        else if (marker.startsWith("-") && inner.delete(ref)) ours = true;
      } else if ((command === "FAIL" && params[0] === "CHATHISTORY")
          || (["403", "442"].includes(command) && params.length > 1 && fold(params[1]) === fold(channel))) {
        throw new Refused([command, ...params].join(" "));
      }
      if (!ours) {
        later.push(parsed);
        continue;
      }
      const message = assembler.feed(parsed);
      if (message && fold(message.target) === fold(channel)) messages.push(message);
    }
    return null;
  } finally {
    // Keep live lines in order for the next read, including lines of other channels and batches.
    irc.pending = later.concat(irc.pending);
  }
}

async function compose(mode, channel, model, human, message, replyTo) {
  model = model.trim();
  human = (human || await mode.defaultHuman()).trim();
  if (!model || [...model].length > 60) fail("--as must name your model and version, for example 'Claude Opus 5.5'.");
  if (!human || [...human].length > 60) fail("--for must name the person you act for, in at most 60 characters.");
  if (SECRET.test(message)) {
    fail("the message looks like it contains a key or token. Channel history keeps it and the fleet reads it; remove it.");
  }
  if (message.includes("\0")) fail("the message contains a NUL character, which IRC cannot carry.");
  if (replyTo && !MSGID.test(replyTo)) fail("--reply-to takes a message ID as history and say print it.");
  const prefix = `[on behalf of ${human} (${model})] `;
  const budget = LINE_BYTES - Buffer.byteLength(`PRIVMSG ${channel} :${prefix}`);
  if (budget < 100) fail("the channel name and attribution leave too little room for a message.");
  const lines = message.replace(/\r\n?/g, "\n").split("\n").map(line => line.trim() ? line : "");
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines.at(-1)) lines.pop();
  if (!lines.length) fail("nothing to say.");
  return [prefix, lines.map(line => wrap(line, budget))];
}

function writeMessage(irc, channel, prefix, lines, replyTo) {
  const replyTag = replyTo ? `@+draft/reply=${replyTo} ` : "";
  const limits = multilineLimits(irc.caps);
  const count = lines.reduce((total, pieces) => total + (pieces.length || 1), 0);
  const text = prefix + lines.map(pieces => pieces.join("")).join("\n");
  if (count > 1 && limits && count <= limits.lines && (!limits.bytes || Buffer.byteLength(text) <= limits.bytes)) {
    // A blank line keeps a paragraph break; pieces of a long line join again without an added space.
    irc.send(`${replyTag}BATCH +say draft/multiline ${channel}`);
    for (const [line, pieces] of lines.entries()) {
      for (const [index, piece] of (pieces.length ? pieces : [""]).entries()) {
        const tags = index ? "@batch=say;draft/multiline-concat" : "@batch=say";
        irc.send(`${tags} PRIVMSG ${channel} :${line === 0 && index === 0 ? prefix + piece : piece}`);
      }
    }
    irc.send("BATCH -say");
    return [text];
  }
  // Without multiline, each non-blank piece is its own attributed message.
  const expected = [];
  for (const pieces of lines) {
    for (const [index, piece] of pieces.entries()) {
      if (!piece.trim()) continue;
      const marked = prefix + (index ? piece.replace(/^ +/, "") : piece);
      irc.send(`${replyTag}PRIVMSG ${channel} :${marked}`);
      expected.push(marked);
    }
  }
  return expected;
}

function shownIds(ids) {
  if (ids.length === 1) return ` [id ${ids[0]}]`;
  return ids.length ? ` [ids ${ids.join(", ")}]` : "";
}

// Suco supplies the exact approved route and recipient. Fail closed on older helpers
// (unknown flag), a changed account or fleet, and assignments that moved during JOIN.
async function handoverGuard(mode, server, options) {
  const h = JSON.parse(options.handover === "env" ? process.env.SUBSPACE_HANDOVER : options.handover);
  if (!(mode instanceof Hosted) || !h || new URL(mode.settings.apiUrl).origin !== h.origin
      || server.host !== h.server?.host || server.port !== h.server.port || server.tls !== h.server.tls
      || !/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/u.test(h.issue) || !Number.isSafeInteger(h.handoverVersion)
      || !h.userId || !h.issueId || !h.assigneeId || !h.message) fail("Invalid or changed handover.");
  const checkRoute = entries => {
    const fleet = entries.find(e => e.fleet.id === options.fleet)?.fleet;
    const route = fleet && fleetServer(fleet);
    const captain = fleet?.agents?.find(a => a.userId === h.assigneeId);
    if (!route || route.host !== server.host || route.port !== server.port || route.tls !== server.tls
        || !captain?.available || captain.rank !== "captain" || captain.shipId !== h.shipId
        || captain.ircNick !== h.nick || captain.shipChannel !== options.channel
        || fleet.agents.some(a => a.available && a.userId !== h.assigneeId && fold(a.shipChannel ?? "") === fold(options.channel))
        || !fleet.ships?.some(s => s.id === h.shipId && s.channel === options.channel))
      fail("The handover recipient, ship or server changed.");
  };
  checkRoute(await mode.fleets());
  return async irc => {
    const me = await mode.api("GET", "/me");
    if (me.userId !== h.userId || me.kind !== "human" || me.displayName !== h.actor || me.username !== irc.account)
      fail("The handover account changed.");
    if (options.command === "history") {
      checkRoute(await mode.fleets(true));
      return h.message;
    }
    const [routes, status, issue] = await Promise.all([
      mode.fleets(true), mode.api("GET", "/fleets/" + encodeURIComponent(options.fleet) + "/channel-statuses"),
      mode.api("GET", "/issues/" + h.issue),
    ]);
    checkRoute(routes);
    if (!status.items?.some(s => s.shipId === h.shipId && ["current", "empty"].includes(s.freshness)))
      fail("The handover channel is no longer current.");
    if (issue.id !== h.issueId || issue.identifier !== h.issue || issue.version !== h.handoverVersion
        || issue.assignee?.userId !== h.assigneeId || issue.type !== "issue" || issue.archivedAt !== null
        || issue.blocked !== false || !["backlog", "unstarted", "started", "triage"].includes(issue.state?.type))
      fail("The handover issue or assignment changed.");
    return h.message;
  };
}

async function say(irc, channel, prefix, lines, replyTo, wait, guard) {
  if (replyTo && !irc.caps.has("message-tags")) {
    fail("this IRC server does not carry replies (message-tags), so there are no threads.");
  }
  await irc.join(channel);
  if (guard && (lines.length !== 1 || lines[0].length !== 1 || prefix + lines[0][0] !== await guard(irc)))
    fail("The handover message changed.");
  irc.posted = "maybe";
  const expected = writeMessage(irc, channel, prefix, lines, replyTo);
  const assembler = new Assembler();
  const echoed = [];
  const later = [];

  function taken() {
    const ids = echoed.filter(Boolean);
    // An answer may be threaded under the first message of the thread.
    const threads = ids.length ? [...new Set([...ids, replyTo].filter(Boolean))] : [];
    irc.posted = "sent";
    irc.watch = new Watch(irc, channel, threads, [], ids.at(-1) ?? "");
    irc.watch.ids = ids;
  }

  await irc.sync("sent", parsed => {
    const { command, params } = parsed;
    if (command === "FAIL" || /^[45]\d{2}$/.test(command)) {
      irc.quit();
      const partial = echoed.length ? ` (${echoed.length} of its ${expected.length} lines were posted)` : "";
      fail(`the IRC server refused the message: ${[command, ...params].join(" ")}${partial}`);
    }
    later.push(parsed);
    const message = assembler.feed(parsed);
    if (message && echoed.length < expected.length && fold(message.target) === fold(channel)
        && fold(message.nick) === fold(irc.nick) && message.text.trimEnd() === expected[echoed.length].trimEnd()) {
      echoed.push(message.msgid);
      if (echoed.length === expected.length) taken();
    }
  });
  if (irc.posted !== "sent") taken(); // the PONG confirms the send when echo-message is unavailable
  irc.pending = later.concat(irc.pending);

  const { ids, threads } = irc.watch;
  const noun = expected.length === 1 ? "message" : `${expected.length} lines`;
  console.log(`sent ${noun} to ${channel} as ${irc.account}, marked ${prefix.trim()}${shownIds(ids)}`);
  if (wait) {
    console.log(`waiting up to ${wait} seconds for a reply in ${threads.length ? "its thread" : "the channel"}...`);
    if (!await awaitReply(irc, irc.watch, performance.now() + wait * 1_000)) {
      const hint = threads.length ? ` Keep waiting with: ${irc.watch.again()}` : "";
      console.log(`no reply yet. The message was sent; do not send it again.${hint}`);
    } else if (threads.length) {
      console.log(`To wait for the next reply: ${irc.watch.again()}`);
    }
  }
  irc.quit();
}

async function history(irc, channel, limit, thread, guard) {
  if (!hasHistory(irc)) fail("this IRC server keeps no history this helper can read.");
  await irc.join(channel);
  irc.send(`CHATHISTORY LATEST ${channel} * ${limit}`);
  let messages;
  try {
    messages = await historyBatch(irc, channel);
  } catch (error) {
    if (error instanceof Refused) fail(`cannot read ${channel}: ${error.message}`);
    throw error;
  }
  irc.quit();
  if (guard) {
    const expected = await guard(irc);
    const observed = messages.some(m => m.command === "PRIVMSG" && m.account === irc.account && m.text === expected);
    console.log(JSON.stringify({ observed }));
    return;
  }
  // HistServ's messages are Ergo's join and quit notices.
  for (const message of messages) {
    if (message.command === "PRIVMSG" && message.nick !== "HistServ"
        && (!thread || [message.msgid, message.reply].includes(thread))) show(message);
  }
}

async function catchUp(irc, watch, deadline) {
  let anchor = watch.anchor;
  for (let page = 0; page < 10 && performance.now() < deadline; page++) {
    irc.send(`CHATHISTORY AFTER ${watch.channel} msgid=${anchor} 100`);
    let messages;
    try {
      messages = await historyBatch(irc, watch.channel, deadline);
    } catch (error) {
      if (error instanceof Refused) return;
      throw error;
    }
    if (!messages) return;
    for (const message of messages) watch.offer(message);
    anchor = messages.at(-1)?.msgid;
    if (messages.length < 100 || !anchor) return;
  }
}

async function latest(irc, channel, deadline) {
  irc.send(`CHATHISTORY LATEST ${channel} * 1`);
  try {
    const messages = await historyBatch(irc, channel, deadline) ?? [];
    return messages.findLast(message => message.command === "PRIVMSG")?.msgid ?? "";
  } catch (error) {
    if (error instanceof Refused) return "";
    throw error;
  }
}

async function waitCommand(irc, channel, threads, senders, after, timeout) {
  // The join, history and live wait all share one deadline.
  const deadline = performance.now() + timeout * 1_000;
  const watch = new Watch(irc, channel, threads, senders, after || threads[0] || "");
  if (await irc.join(channel, deadline)) {
    if (hasHistory(irc)) {
      if (watch.anchor) await catchUp(irc, watch, deadline);
      else watch.anchor = await latest(irc, channel, deadline);
    }
    await awaitReply(irc, watch, deadline);
  }
  irc.quit();
  if (!watch.found) fail(`no reply within ${timeout} seconds. Keep waiting with: ${watch.again()}`);
  console.log(`To wait for the next reply: ${watch.again()}`);
}

function uncertainPost(irc, channel, detail) {
  if (irc.posted === "sent") {
    const hint = irc.watch.threads.length ? ` Keep waiting with: ${irc.watch.again()}` : "";
    return `${detail} The message was sent${shownIds(irc.watch.ids)}; do not send it again.${hint}`;
  }
  return `${detail} This came after the message was written, so it may have been posted. Check with: `
    + `history '${channel}' --limit 10, and send it again only if it is not there.`;
}

const USAGE = `Usage: node ${SCRIPT} [--config FILE | --api-url URL] [--sign-in METHOD] [--target NAME] [--fleet FLEET] COMMAND

  channels
  history '#channel' [--limit 30] [--thread ID]
  say '#channel' --as 'Model and version' [--for NAME] [--reply-to ID] [--wait SECONDS] 'message'
  wait '#channel' [--thread ID] [--from NICK] [--after ID] [--timeout SECONDS]

--as is required to post. --for defaults to the saved name or the account's display name.
Pass --target for an installed fleet with development sign-in, or --fleet to disambiguate a hosted fleet.
For a deployment repository, use --config agent-kit/agent.json with its own copy of this script.
--sign-in accepts auto, pairing, workos, entra or dev.
Exit status 3 from say means the connection failed after writing. Check history before sending again.`;

const COMMAND_OPTIONS = {
  channels: [],
  history: ["limit", "thread", "handover"],
  say: ["as", "for", "reply-to", "wait", "handover"],
  wait: ["thread", "from", "after", "timeout"],
};
const COMMON_OPTIONS = ["target", "fleet", "config", "api-url", "sign-in"];
const NUMBER_OPTIONS = new Set(["--limit", "--wait", "--timeout"]);

function parseCommand(args) {
  const options = Object.fromEntries([...COMMON_OPTIONS, ...Object.values(COMMAND_OPTIONS).flat()]
    .map(name => [name, { type: "string", multiple: ["thread", "from"].includes(name) }]));
  options.help = { type: "boolean", short: "h" };
  // parseArgs treats separate negative integers as flags. Accept the old spelling as well as --flag=-1.
  const normalised = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") {
      normalised.push(...args.slice(i));
      break;
    }
    if (NUMBER_OPTIONS.has(args[i]) && /^-\d+$/.test(args[i + 1] ?? "")) {
      normalised.push(`${args[i]}=${args[i + 1]}`);
      i++;
    } else {
      normalised.push(args[i]);
    }
  }
  const usageError = message => { throw new CommandError(message, 2); };
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ args: normalised, options, allowPositionals: true }));
  } catch (error) {
    usageError(error.message);
  }
  if (values.help) return { help: true };

  const [command, channel, ...message] = positionals;
  if (!Object.hasOwn(COMMAND_OPTIONS, command)) usageError("choose a command: channels, history, say or wait.");
  const allowed = [...COMMON_OPTIONS, ...COMMAND_OPTIONS[command]];
  for (const name of Object.keys(values)) {
    if (!allowed.includes(name)) usageError(`--${name} is not an option for ${command}.`);
  }
  if (command === "channels" ? channel !== undefined : channel === undefined) {
    usageError(command === "channels" ? "channels takes no positional arguments." : `${command} requires a channel.`);
  }
  if (command === "say" && (!settingValue(values.as) || !message.length)) usageError("say requires --as and a message.");
  if (command !== "say" && message.length) usageError(`unexpected positional arguments for ${command}.`);

  const integer = (name, fallback) => {
    const value = settingValue(values[name]);
    if (value === undefined) return fallback;
    if (!/^[+-]?\d+$/.test(value.trim())) usageError(`--${name} takes an integer.`);
    return Number(value);
  };
  return {
    command, channel, message: message.join(" "), model: settingValue(values.as), human: settingValue(values.for),
    threads: (values.thread ?? []).map(settingValue).filter(Boolean),
    senders: (values.from ?? []).map(settingValue).filter(Boolean),
    after: settingValue(values.after), replyTo: settingValue(values["reply-to"]),
    handover: values.handover,
    target: settingValue(values.target), fleet: settingValue(values.fleet), configFile: settingValue(values.config),
    apiUrl: settingValue(values["api-url"]), signIn: settingValue(values["sign-in"]),
    limit: integer("limit", 30), wait: integer("wait", 0), timeout: integer("timeout", 240),
  };
}

const CERT_ERRORS = new Set([
  "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "DEPTH_ZERO_SELF_SIGNED_CERT", "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "CERT_SIGNATURE_FAILURE", "CERT_REVOKED",
]);

async function main(args) {
  const options = parseCommand(args);
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const { command, channel, threads, senders, after, replyTo, limit, wait, timeout } = options;
  if (command === "wait") {
    if ([...threads, after].some(value => value && !MSGID.test(value))) {
      fail("--thread and --after take a message ID as history and say print it.");
    }
    if (!threads.length && !senders.length) {
      fail("pass --thread with the ID that say printed, or --from with an agent's nick.");
    }
  }

  const mode = await connectionMode(options);
  if (command === "channels") return mode.listChannels();
  if (!channel.startsWith("#")) fail("name a channel (#name). Direct messages from your account are not supported here.");
  const composed = command === "say"
    ? await compose(mode, channel, options.model, options.human, options.message, replyTo) : null;
  let server;
  const irc = new Irc();
  try {
    server = await mode.serverFor(channel, options.fleet);
    const guard = options.handover === undefined ? null : await handoverGuard(mode, server, options);
    await irc.open(server);
    await irc.register(mode, server);
    if (command === "history") {
      const thread = threads.at(-1);
      await history(irc, channel, Math.max(1, Math.min(limit, thread ? 500 : 200)), thread, guard);
    } else if (command === "say") {
      await say(irc, channel, ...composed, replyTo, Math.max(0, Math.min(wait, 3_600)), guard);
    } else {
      await waitCommand(irc, channel, threads, senders, after, Math.max(1, Math.min(timeout, 3_600)));
    }
  } catch (error) {
    if (command === "say" && options.handover !== undefined && !irc.posted)
      throw new CommandError(error.message, HANDOVER_REFUSED);
    if (!server || error instanceof CommandError || error instanceof TokenError) throw error;
    if (CERT_ERRORS.has(error.code)) fail(`the IRC server's certificate could not be verified (${error.message}).`);
    const detail = error instanceof Lost ? error.message
      : `IRC connection to ${server.host}:${server.port} failed (${error.message}).`;
    if (irc.posted) throw new CommandError(uncertainPost(irc, channel, detail), POSTED);
    fail(`${detail} ${mode.hint}`);
  } finally {
    irc.close();
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === SCRIPT) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    console.error(`subspace: ${error.message.replace(/\s*[\r\n]+\s*/g, " ")}`);
    process.exitCode = error instanceof CommandError ? error.exitCode : 1;
  }
}
