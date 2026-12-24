#!/usr/bin/env node
// Put local screenshots and Capn cards on a Subspace issue as evidence, and check the tools that
// capturing evidence needs. It signs in through subspace_token.mjs beside it, with a fresh token for
// every request, and uses only the evidence entry's own routes, never the issue's images or attachments.
//
//   node subspace_evidence.mjs add --issue KEY --title TEXT [--note TEXT | --note-file FILE]
//        [--image FILE]... [--pr URL] [--commit SHA] [--spec FILE]
//   node subspace_evidence.mjs list --issue KEY
//   node subspace_evidence.mjs doctor [--capture desktop|web|ios]...
//
// add and list take --config FILE or --api-url URL, and --sign-in METHOD, as subspace_token.mjs does.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { TokenError, accessToken, loadSettings, settingValue } from "./subspace_token.mjs";

const SCRIPT = fileURLToPath(import.meta.url);
export const MAX_BYTES = 10 * 1024 * 1024;
export const MAX_SIDE = 4096;
export const MAX_IMAGES = 12;
const TIMEOUT = 60_000;
const RESPONSE_LIMIT = 4 * 1024 * 1024;
const hostedAgent = new HttpsAgent({ proxyEnv: process.env });
// Failures before a request leaves this computer: the API cannot have acted on it.
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

export class CommandError extends Error {}
/** A write whose outcome is unknown: the API may or may not have applied it. */
export class UncertainError extends CommandError {}
/** The API answered with an error status. */
export class ApiProblem extends CommandError {
  constructor(status, body, what) {
    const detail = typeof body?.detail === "string" && body.detail ? `: ${body.detail}` : "";
    super(`${what} failed with HTTP ${status}${detail}.`);
    this.status = status;
    this.type = typeof body?.type === "string" ? body.type : undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Images, checked before anything is sent.

const CONTENT_TYPES = { png: "image/png", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function jpegSize(bytes) {
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1];
    if (marker === 0xff) {
      at += 1;
    } else if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      at += 2;
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      // A start-of-frame segment: precision, then height and width.
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    } else {
      at += 2 + bytes.readUInt16BE(at + 2);
    }
  }
  return undefined;
}

function webpSize(bytes) {
  const chunk = bytes.toString("latin1", 12, 16);
  if (chunk === "VP8X" && bytes.length >= 30) {
    return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
  }
  if (chunk === "VP8L" && bytes.length >= 25 && bytes[20] === 0x2f) {
    const bits = bytes.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  if (chunk === "VP8 " && bytes.length >= 30 && bytes.readUIntBE(23, 3) === 0x9d012a) {
    return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  return undefined;
}

/** The format and dimensions of an image, read from its own bytes, or undefined for anything else. */
export function imageInfo(bytes) {
  const text = (start, end) => bytes.toString("latin1", start, end);
  let type;
  let size;
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(PNG_SIGNATURE) && text(12, 16) === "IHDR") {
    type = "png";
    size = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  } else if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    type = "jpeg";
    size = jpegSize(bytes);
  } else if (bytes.length >= 10 && ["GIF87a", "GIF89a"].includes(text(0, 6))) {
    type = "gif";
    size = { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  } else if (bytes.length >= 16 && text(0, 4) === "RIFF" && text(8, 12) === "WEBP") {
    type = "webp";
    size = webpSize(bytes);
  }
  if (!type || !size?.width || !size?.height) return undefined;
  return { type, contentType: CONTENT_TYPES[type], ...size };
}

/** Read and check one image, or say exactly why it cannot be evidence. */
export function readImage(path) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new CommandError(`${path}: no such file.`);
  if (stat.size > MAX_BYTES) throw new CommandError(`${path}: larger than 10 MiB.`);
  return checkedImage(path, readFileSync(path));
}

export function checkedImage(path, bytes) {
  if (bytes.length > MAX_BYTES) throw new CommandError(`${path}: larger than 10 MiB.`);
  const info = imageInfo(bytes);
  if (!info) throw new CommandError(`${path}: not a PNG, JPEG, GIF or WebP image.`);
  if (info.width > MAX_SIDE || info.height > MAX_SIDE) {
    throw new CommandError(`${path}: ${info.width} x ${info.height} px is over ${MAX_SIDE} px on a side.`);
  }
  return { path, name: basename(path), bytes, sha256: createHash("sha256").update(bytes).digest("hex"), ...info };
}

// ---------------------------------------------------------------------------------------------
// The API: a fresh token for each request, no redirects, and a clear line between a request the
// API refused and one whose outcome is unknown.

function loopback(hostname) {
  return hostname === "localhost" || hostname === "[::1]" || hostname.startsWith("127.");
}

function send(url, { method, headers, body }) {
  const address = new URL(url);
  const secure = address.protocol === "https:";
  const agent = loopback(address.hostname) ? false : secure ? hostedAgent : undefined;
  return new Promise((resolve, reject) => {
    const outgoing = (secure ? httpsRequest : httpRequest)(address, {
      method, headers, agent, signal: AbortSignal.timeout(TIMEOUT),
    }, response => {
      const chunks = [];
      let length = 0;
      response.on("data", chunk => {
        length += chunk.length;
        if (length > RESPONSE_LIMIT) response.destroy(new Error("The response is too large."));
        else chunks.push(chunk);
      });
      response.on("end", () => resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

export function apiClient(settings) {
  return evidenceClient(settings.apiUrl, () => accessToken(settings));
}

export function evidenceClient(origin, token) {
  const base = `${origin}/api/v1`;

  async function call(method, path, what, { json, form } = {}) {
    const write = method !== "GET";
    // A paired device's token works once, so every request asks for its own.
    const headers = { Accept: "application/json", Authorization: `Bearer ${await token()}` };
    let body;
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(json);
    } else if (form) {
      headers["Content-Type"] = form.type;
      body = form.body;
    }
    let reply;
    try {
      reply = await send(`${base}${path}`, { method, headers, body });
    } catch (error) {
      if (!write || NOT_SENT.has(error.code)) throw new CommandError(`${what} failed: cannot reach ${origin}.`);
      throw new UncertainError(`${what}: no answer from ${origin}, so it may or may not have happened.`);
    }
    if (reply.status >= 300 && reply.status < 400) {
      throw new CommandError(`${what} failed: the API answered with a redirect (HTTP ${reply.status}), which this helper never follows.`);
    }
    // A gateway's error says nothing about whether the API itself acted.
    if (write && [502, 504].includes(reply.status)) {
      throw new UncertainError(`${what}: HTTP ${reply.status} from a gateway, so it may or may not have happened.`);
    }
    let parsed;
    try {
      parsed = reply.text ? JSON.parse(reply.text) : undefined;
    } catch {
      parsed = undefined;
    }
    if (reply.status < 200 || reply.status >= 300) throw new ApiProblem(reply.status, parsed, what);
    if (parsed === undefined) {
      if (write) throw new UncertainError(`${what}: the API's answer could not be read, so it may or may not have happened.`);
      throw new CommandError(`${what} failed: the API's answer could not be read.`);
    }
    return parsed;
  }

  const issuePath = issue => `/issues/${encodeURIComponent(issue)}`;
  const entryPath = (issue, id) => `${issuePath(issue)}/evidence/${encodeURIComponent(id)}`;
  return {
    issue: issue => call("GET", issuePath(issue), `Reading ${issue}`),
    async list(issue) { return (await this.inspect(issue)).entries; },
    async inspect(issue) {
      const entries = [];
      let cursor, actor;
      do {
        const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
        const page = await call("GET", `${issuePath(issue)}/evidence?${query}`, `Listing ${issue}'s evidence`);
        if (cursor && actor !== page.guardedActorId) throw new CommandError("The publishing account changed.");
        actor = page.guardedActorId;
        entries.push(...page.items);
        cursor = page.nextCursor;
      } while (cursor);
      return { entries, actor };
    },
    entry: (issue, id) => call("GET", entryPath(issue, id), `Reading evidence ${id}`),
    create: (issue, fields) => call("POST", `${issuePath(issue)}/evidence`, "Adding the evidence entry", { json: fields }),
    edit: (issue, id, fields) => call("PATCH", entryPath(issue, id), `Editing evidence ${id}`, { json: fields }),
    remove: (issue, id, version) => call("POST", `${entryPath(issue, id)}/remove`, `Removing evidence ${id}`, { json: { version } }),
    save(issue, fields, expected, removeMediaIds = []) {
      return call("POST", `${issuePath(issue)}/evidence/for-pr`, "Saving PR evidence",
        { json: { ...fields, expected, removeMediaIds } });
    },
    upload(issue, id, image, key, guard = {}) {
      const boundary = `subspace-evidence-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
      const name = image.name.replace(/["\r\n\\]/g, "_");
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="idempotencyKey"\r\n\r\n${key}\r\n`),
        ...Object.entries(guard).map(([field, value]) =>
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`)),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n`
          + `Content-Type: ${image.contentType}\r\n\r\n`),
        image.bytes,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      return call("POST", `${entryPath(issue, id)}/images`, `Uploading ${image.path}`,
        { form: { body, type: `multipart/form-data; boundary=${boundary}` } });
    },
    unlink: (issue, id, mediaId) =>
      call("POST", `${entryPath(issue, id)}/images/${encodeURIComponent(mediaId)}/remove`, `Removing screenshot ${mediaId}`),
  };
}

// ---------------------------------------------------------------------------------------------
// Retry keys. The same run sends the same keys, so running it again after a lost reply replays the
// first result instead of adding a second copy.

function key(prefix, ...parts) {
  return `${prefix}-${createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 48)}`;
}

/** An entry's key: the issue, the pull request (or the title when there is none) and the commit. */
export const entryKey = (issueId, { pullRequestUrl, title, commitSha }) =>
  key("evidence", issueId, pullRequestUrl ? `pr:${pullRequestUrl}` : `title:${title}`, commitSha ?? "");
/** A screenshot's key: the entry and the file's SHA-256, and a media revision once that key is spent. */
export const imageKey = (evidenceId, sha256, revision) =>
  key("image", evidenceId, sha256, ...(revision === undefined ? [] : [`revision:${revision}`]));

// ---------------------------------------------------------------------------------------------
// add

function readSpec(path) {
  let spec;
  try {
    spec = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new CommandError(`${path}: ${error.code === "ENOENT" ? "no such file" : "not a JSON spec"}.`);
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new CommandError(`${path}: not a JSON spec.`);
  for (const name of ["title", "description", "issue", "pullRequest", "commit"]) {
    if (spec[name] !== undefined && typeof spec[name] !== "string") throw new CommandError(`${path}: ${name} must be text.`);
  }
  return spec;
}

/**
 * What an add asks for, from its flags and an optional Capn spec, with every file checked. A flag
 * overrides the spec. The run describes the whole entry: a note or commit it leaves out is cleared.
 */
export function readRequest(values, cards = []) {
  for (const name of ["issue", "title", "pr", "commit", "spec", "note-file"]) {
    if (values[name] !== undefined && !values[name].trim()) throw new CommandError(`--${name} needs a value.`);
  }
  if (values.note !== undefined && values["note-file"] !== undefined) throw new CommandError("Give --note or --note-file, not both.");
  const spec = values.spec === undefined ? {} : readSpec(values.spec);
  let note = values.note ?? spec.description;
  if (values["note-file"] !== undefined) {
    if (!statSync(values["note-file"], { throwIfNoEntry: false })?.isFile()) {
      throw new CommandError(`${values["note-file"]}: no such file.`);
    }
    note = readFileSync(values["note-file"], "utf8");
  }
  const issue = (values.issue ?? spec.issue)?.trim();
  const title = (values.title ?? spec.title)?.trim();
  const pullRequestUrl = (values.pr ?? spec.pullRequest)?.trim() || null;
  const commitSha = (values.commit ?? spec.commit)?.trim().toLowerCase() || null;
  if (!issue) throw new CommandError("Name the issue with --issue, or issue in the spec.");
  if (!title) throw new CommandError("Give the entry a title with --title, or title in the spec.");
  if (title.length > 200 || /[\r\n]/.test(title)) throw new CommandError("The title is one line of at most 200 characters.");
  if (note !== undefined && note.length > 10_000) throw new CommandError("The note is at most 10,000 characters.");
  if (pullRequestUrl && !/^https:\/\/[^\s/@]+\/\S*$/.test(pullRequestUrl)) throw new CommandError("--pr must be an https URL.");
  if (commitSha && !/^[0-9a-f]{7,64}$/.test(commitSha)) throw new CommandError("--commit must be 7 to 64 hexadecimal characters.");
  const images = [...cards];
  for (const path of values.image ?? []) {
    if (!path.trim()) throw new CommandError("--image needs a file.");
    const image = readImage(path);
    // The same picture given twice is one screenshot.
    if (!images.some(other => other.sha256 === image.sha256)) images.push(image);
  }
  if (images.length > MAX_IMAGES) throw new CommandError(`An entry holds at most ${MAX_IMAGES} screenshots.`);
  // A blank note is no note, as the API stores it.
  return { issue, images, fields: { title, note: note?.trim() ? note : null, pullRequestUrl, commitSha } };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** Upload one screenshot, with a fresh key only when an earlier copy was removed from the entry. */
async function uploadImage(api, issue, entry, image, guard) {
  try {
    return await api.upload(issue, entry.id, image, imageKey(entry.id, image.sha256), guard);
  } catch (error) {
    if (!(error instanceof ApiProblem && error.status === 410)) throw error;
  }
  // This picture was on the entry once and was removed, which spends its first key. A key from the
  // entry's current media revision stays the same for a retry until the new copy is published.
  const { mediaRevision } = await api.entry(issue, entry.id);
  return api.upload(issue, entry.id, image, imageKey(entry.id, image.sha256, mediaRevision), guard);
}

/** Upload screenshots in turn, stopping at the first failure. */
async function uploadAll(api, issue, entry, images, expectedActorId) {
  const uploaded = [];
  for (const image of images) {
    try {
      const guard = expectedActorId ? {
        expectedActorId, version: entry.version, expectedMediaRevision: entry.mediaRevision + uploaded.length,
      } : undefined;
      const result = await uploadImage(api, issue, entry, image, guard);
      if (guard && result.mediaRevision !== guard.expectedMediaRevision + 1)
        throw new CommandError("Media changed during upload. Check the entry and preview again.");
      uploaded.push(result);
    } catch (error) {
      const inProgress = error instanceof ApiProblem && error.type?.endsWith(":upload-in-progress");
      return { uploaded, error: inProgress ? new UncertainError(`An earlier upload of ${image.path} is still in progress.`) : error };
    }
  }
  return { uploaded };
}

/**
 * The error that ends a run, with where the entry stands. Nothing is undone: a retry with the same
 * key, or another writer, may share a screenshot or entry this run made, so only running the same
 * command again, which sends the same keys, finishes the work.
 */
function failed(error, ...notes) {
  const parts = [error.message, ...notes.filter(Boolean),
    "Nothing was undone. Run the same command again: it sends the same keys, so it finishes the work without a second copy."];
  return new (error instanceof UncertainError ? UncertainError : CommandError)(parts.join(" "));
}

/**
 * The error that ends an edit someone else may have overtaken. Running the same command again
 * would update from their version and could remove their screenshots, so the person looks first.
 */
function inspectFirst(error, entry, ...notes) {
  const parts = [error.message, ...notes.filter(Boolean),
    `Nothing was undone and nothing else was changed. Do not run this command again as it is: first read entry ${entry.id} `
      + "(list --issue) and the pull request's current head, then decide whether a new update is still right."];
  return new (error instanceof UncertainError ? UncertainError : CommandError)(parts.join(" "));
}

const uploadedNote = (uploaded, entry) => uploaded.length
  ? `${plural(uploaded.length, "screenshot")} of this run ${uploaded.length === 1 ? "is" : "are"} on entry ${entry.id}.`
  : "";

async function addNew(api, { issue, images }, created) {
  const { uploaded, error } = await uploadAll(api, issue, created, images);
  if (error) throw failed(error, `Entry ${created.id} was added.`, uploadedNote(uploaded, created));
  return `added evidence ${created.id} on ${issue} with ${plural(uploaded.length, "screenshot")}`;
}

function imageChanges(images, entry) {
  const wanted = new Set(images.map(image => image.sha256));
  const kept = new Set();
  const drop = [];
  for (const image of entry.media) {
    if (wanted.has(image.sha256) && !kept.has(image.sha256)) kept.add(image.sha256);
    else drop.push(image);
  }
  const missing = images.filter(image => !kept.has(image.sha256));
  if (entry.media.length + missing.length > MAX_IMAGES) {
    throw new CommandError(`Entry ${entry.id} has ${plural(entry.media.length, "screenshot")} and this run adds `
      + `${missing.length}. An entry holds at most ${MAX_IMAGES}, and the old ones stay until the new ones are in: `
      + "remove the ones that no longer apply first, or add fewer.");
  }
  return { kept, drop, missing };
}

/**
 * Bring an entry up to what this run describes. New screenshots go up first and the old ones stay
 * until they are in and the entry's text is saved, so a failure loses nothing the entry showed.
 */
async function update(api, { issue, images, fields }, entry) {
  const { kept, drop, missing } = imageChanges(images, entry);
  const { uploaded, error } = await uploadAll(api, issue, entry, missing);
  if (error) throw failed(error, uploadedNote(uploaded, entry));
  const changed = Object.fromEntries(Object.entries(fields).filter(([name, value]) => entry[name] !== value));
  if (Object.keys(changed).length) {
    try {
      await api.edit(issue, entry.id, { version: entry.version, ...changed });
    } catch (failure) {
      // A stale version means another writer won; an unanswered edit may or may not have been saved.
      if (failure instanceof ApiProblem && failure.status === 409) {
        throw inspectFirst(new CommandError(`Entry ${entry.id} was changed by someone else meanwhile.`), entry,
          uploadedNote(uploaded, entry));
      }
      if (failure instanceof UncertainError) throw inspectFirst(failure, entry, uploadedNote(uploaded, entry));
      throw failed(failure, uploadedNote(uploaded, entry));
    }
  }
  const left = [];
  for (const image of drop) {
    try {
      await api.unlink(issue, entry.id, image.id);
    } catch {
      left.push(image.fileName);
    }
  }
  if (left.length) throw new CommandError(`Updated entry ${entry.id}, but could not remove ${left.join(", ")}; run the command again.`);
  if (!uploaded.length && !drop.length && !Object.keys(changed).length) return `unchanged evidence ${entry.id} on ${issue}`;
  return `updated evidence ${entry.id} on ${issue}: kept ${kept.size}, uploaded ${uploaded.length}, removed ${drop.length}`;
}

function matchingEntry({ issue, fields }, entries) {
  const url = fields.pullRequestUrl;
  const matches = entries.filter(row => url
    ? row.pullRequestUrl?.toLowerCase() === url.toLowerCase()
    : row.pullRequestUrl === null && row.title === fields.title);
  if (matches.length > 1 || matches.some(row => row.pullRequestUrl !== url))
    throw new CommandError(`${issue} has ${matches.length} entries for ${url ?? JSON.stringify(fields.title) + " with no pull request"} (${matches.map(m => m.id).join(", ")}). It is not clear which to update. Resolve duplicate or noncanonical entries before publishing.`);
  return matches[0] ?? null;
}

function guardedPlan(api, id, { fields, images }, previous, expectedActorId) {
  const changes = imageChanges(images, previous ?? { media: [] });
  const publish = () => publishDelivery(api, id, { ...fields, expectedActorId }, previous, changes);
  return { id, previous, publish };
}

/** A preview requires a canonical issue and the same account on every read and write. */
export async function planDelivery(api, request, expectedActorId) {
  const { id, identifier } = await api.issue(request.issue);
  if (identifier !== request.issue) throw new CommandError("Check the current issue key.");
  const { entries, actor } = await api.inspect(id);
  if (!actor) throw new CommandError("Update the API to support guarded PR evidence.");
  if (expectedActorId !== actor) throw new CommandError("The publishing account changed.");
  return guardedPlan(api, id, request, matchingEntry(request, entries), actor);
}

async function publishDelivery(api, id, fields, previous, { missing, drop }) {
  const entry = previous ?? await api.save(id, { ...fields, idempotencyKey: entryKey(id, fields) }, null);
  const { uploaded, error } = await uploadAll(api, id, entry, missing, fields.expectedActorId);
  if (error) {
    if (error instanceof CommandError)
      error.message += " " + (uploadedNote(uploaded, entry) || "Check entry " + entry.id + ".");
    throw error;
  }
  const expected = { id: entry.id, version: entry.version, mediaRevision: entry.mediaRevision + uploaded.length };
  if (!previous && !missing.length) return "added evidence " + entry.id;
  const saved = await api.save(id, fields, expected, drop.map(image => image.id));
  const unchanged = !missing.length && !drop.length && saved.version === previous?.version;
  return (unchanged ? "unchanged" : previous ? "updated" : "added") + " evidence " + entry.id;
}

export async function add(api, request) {
  const { id } = await api.issue(request.issue);
  const { entries, actor } = await api.inspect(request.issue);
  const previous = matchingEntry(request, entries);
  // Only the standalone command supports older servers and work without a PR.
  if (!actor || !request.fields.pullRequestUrl)
    return previous ? update(api, request, previous) : createLegacy(api, request, id, entries);
  try {
    return await guardedPlan(api, id, request, previous, actor).publish();
  } catch (error) {
    if (error instanceof CommandError)
      error.message += " Inspect the entry and its screenshots before retrying.";
    throw error;
  }
}

async function createLegacy(api, request, issueId, live) {
  const { issue, fields } = request;
  let created;
  try {
    created = await api.create(issue, { ...fields, idempotencyKey: entryKey(issueId, fields) });
  } catch (error) {
    if (error instanceof ApiProblem && error.status === 410) {
      throw new CommandError("The entry this command added before was removed, so it is not added again. "
        + "Change the commit or title to add a new one.");
    }
    throw error instanceof UncertainError ? failed(error) : error;
  }
  // A replay returns the entry an earlier run made. If it is live, bring it up to date instead.
  const earlier = live.find(entry => entry.id === created.id);
  return earlier ? update(api, request, earlier) : addNew(api, request, created);
}

export function formatList(issue, entries) {
  if (!entries.length) return `${issue} has no evidence.`;
  return entries.map(entry => [
    `${entry.id}  ${entry.title}`,
    ...(entry.pullRequestUrl ? [`  pull request: ${entry.pullRequestUrl}`] : []),
    ...(entry.commitSha ? [`  commit: ${entry.commitSha}`] : []),
    `  ${plural(entry.media.length, "screenshot")}${entry.media.length ? `: ${entry.media.map(image => image.fileName).join(", ")}` : ""}`,
  ].join("\n")).join("\n");
}

// ---------------------------------------------------------------------------------------------
// doctor: what capturing evidence needs on this computer, and how to install what is missing. It
// installs nothing itself.

export const CAPTURES = ["desktop", "web", "ios"];
const INSTALL = {
  node: { darwin: "brew install node", linux: "your distribution's Node.js 22 package, or https://nodejs.org/",
    win32: "winget install OpenJS.NodeJS.LTS" },
  git: { darwin: "xcode-select --install", linux: "sudo apt-get install git", win32: "winget install Git.Git" },
  uv: { darwin: "brew install uv", linux: "curl -LsSf https://astral.sh/uv/install.sh | sh",
    win32: "winget install astral-sh.uv, or powershell -ExecutionPolicy ByPass -c \"irm https://astral.sh/uv/install.ps1 | iex\"" },
  Xvfb: { linux: "sudo apt-get install xvfb" },
  "xvfb-run": { linux: "sudo apt-get install xvfb" },
  "dbus-run-session": { linux: "sudo apt-get install dbus-daemon" },
  xauth: { linux: "sudo apt-get install xauth" },
  chromium: { darwin: "pnpm exec playwright install chromium", linux: "pnpm exec playwright install --with-deps chromium",
    win32: "pnpm exec playwright install chromium" },
  xcode: { darwin: "install Xcode from the App Store, then run xcode-select --install" },
  vulkan: { linux: "sudo apt-get install libvulkan1 mesa-vulkan-drivers (Mesa lavapipe gives software Vulkan without a GPU)" },
};
const LINUX_DESKTOP = ["Xvfb", "xvfb-run", "dbus-run-session", "xauth"];

function onPath(name, { env, platform, isFile }) {
  const windows = platform === "win32";
  const extensions = windows ? (env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";") : [""];
  return (env.PATH ?? "").split(windows ? ";" : delimiter).filter(Boolean)
    .some(directory => extensions.some(extension => isFile(join(directory, name + extension))));
}

/**
 * Where the Vulkan loader looks for driver (ICD) manifests on Linux: VK_DRIVER_FILES or the older
 * VK_ICD_FILENAMES replace the search, otherwise the XDG config and data folders and /etc.
 */
export function vulkanManifestPlaces({ env, home }) {
  const override = settingValue(env.VK_DRIVER_FILES) ?? settingValue(env.VK_ICD_FILENAMES);
  if (override) return { override: true, places: override.split(":").filter(Boolean) };
  const list = (value, fallback) => (settingValue(value) ?? fallback).split(":").filter(Boolean);
  return { override: false, places: [
    join(settingValue(env.XDG_CONFIG_HOME) ?? join(home, ".config"), "vulkan", "icd.d"),
    ...list(env.XDG_CONFIG_DIRS, "/etc/xdg").map(directory => join(directory, "vulkan", "icd.d")),
    "/etc/vulkan/icd.d",
    join(settingValue(env.XDG_DATA_HOME) ?? join(home, ".local", "share"), "vulkan", "icd.d"),
    ...list(env.XDG_DATA_DIRS, "/usr/local/share:/usr/share").map(directory => join(directory, "vulkan", "icd.d")),
  ] };
}

/** Whether a readable JSON driver manifest is installed. It says nothing about whether the driver works. */
function vulkanManifest(system) {
  const manifest = path => {
    try {
      return typeof JSON.parse(system.readFile(path))?.ICD === "object";
    } catch {
      return false;
    }
  };
  const { places } = vulkanManifestPlaces(system);
  return places.some(place => (place.endsWith(".json") && system.isFile(place) ? manifest(place)
    : system.list(place).some(name => name.endsWith(".json") && manifest(join(place, name)))));
}

function playwrightBrowsers({ env, platform, home }) {
  if (settingValue(env.PLAYWRIGHT_BROWSERS_PATH)) return env.PLAYWRIGHT_BROWSERS_PATH;
  if (platform === "darwin") return join(home, "Library", "Caches", "ms-playwright");
  if (platform === "win32") return join(env.LOCALAPPDATA ?? join(home, "AppData", "Local"), "ms-playwright");
  return join(env.XDG_CACHE_HOME ?? join(home, ".cache"), "ms-playwright");
}

/**
 * The doctor's findings. `system` holds every lookup (platform, Node version, environment, home,
 * isFile, list and readFile), so tests can stub them.
 */
export function doctor(captures, system) {
  const { platform } = system;
  const results = [];
  const need = (name, found, install) => results.push({ name, found,
    fix: found ? "" : INSTALL[install]?.[platform] ? `install with: ${INSTALL[install][platform]}` : install });
  const tool = name => need(name, onPath(name, system), name);
  const major = Number(system.nodeVersion.replace(/^v/, "").split(".")[0]);
  need(`Node.js 22 or later (this is ${system.nodeVersion})`, major >= 22, "node");
  tool("git");
  tool("uv");
  for (const capture of new Set(captures)) {
    if (capture === "desktop" && platform === "win32") {
      need("desktop capture", false, "desktop capture does not run on Windows yet (SUB-155): capture on macOS or Linux");
    } else if (capture === "desktop" && platform === "linux") {
      LINUX_DESKTOP.forEach(tool);
      need("Vulkan driver manifest", vulkanManifest(system), "vulkan");
    } else if (capture === "web") {
      need("Playwright's Chromium", system.list(playwrightBrowsers(system)).some(name => name.startsWith("chromium")), "chromium");
    } else if (capture === "ios" && platform !== "darwin") {
      need("iOS capture", false, "iOS capture needs macOS with Xcode");
    } else if (capture === "ios") {
      for (const name of ["xcrun", "xcodebuild"]) need(name, onPath(name, system), "xcode");
    }
  }
  return { ok: results.every(result => result.found), results };
}

export function formatDoctor({ ok, results }) {
  const lines = results.map(({ name, found, fix }) => (found ? `ok       ${name}` : `missing  ${name}: ${fix}`));
  lines.push(ok ? "Everything evidence needs is here." : "Ask the person before running any install command, then run doctor again.");
  return lines.join("\n");
}

function localSystem() {
  return {
    platform: process.platform,
    nodeVersion: process.version,
    env: process.env,
    home: homedir(),
    isFile: path => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
    readFile: path => readFileSync(path, "utf8"),
    list(path) {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
  };
}

// ---------------------------------------------------------------------------------------------

const USAGE = `Usage:
  node subspace_evidence.mjs add --issue KEY --title TEXT [--note TEXT | --note-file FILE]
       [--image FILE]... [--pr URL] [--commit SHA] [--spec FILE]
  node subspace_evidence.mjs list --issue KEY
  node subspace_evidence.mjs doctor [--capture desktop|web|ios]...
add and list also take [--config FILE | --api-url URL] [--sign-in METHOD].`;

const OPTIONS = {
  issue: { type: "string" }, title: { type: "string" }, note: { type: "string" }, "note-file": { type: "string" },
  image: { type: "string", multiple: true }, pr: { type: "string" }, commit: { type: "string" }, spec: { type: "string" },
  capture: { type: "string", multiple: true }, config: { type: "string" }, "api-url": { type: "string" },
  "sign-in": { type: "string" }, help: { type: "boolean" },
};

/** Run one command. Returns its output and exit code; throws a CommandError for a refused run. */
export async function main(argv, system = localSystem()) {
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  } catch (error) {
    throw new CommandError(error.message);
  }
  const { values, positionals: [command, ...extra] } = parsed;
  if (values.help) return { output: USAGE, code: 0 };
  if (!command) return { output: USAGE, code: 2 };
  if (extra.length) throw new CommandError(`Unexpected ${extra.join(" ")}.`);
  if (command === "doctor") {
    const captures = values.capture ?? [];
    const unknown = captures.filter(capture => !CAPTURES.includes(capture));
    if (unknown.length) throw new CommandError(`--capture is desktop, web or ios, not ${unknown.join(", ")}.`);
    const report = doctor(captures, system);
    return { output: formatDoctor(report), code: report.ok ? 0 : 1 };
  }
  if (!["add", "list"].includes(command)) throw new CommandError(`Unknown command ${command}.\n${USAGE}`);
  if (values.config !== undefined && values["api-url"] !== undefined) throw new CommandError("--config and --api-url cannot be used together.");
  // Every file is checked before the first request.
  const request = command === "add" ? readRequest(values) : undefined;
  const issue = request?.issue ?? values.issue?.trim();
  if (!issue) throw new CommandError("Name the issue with --issue.");
  const settings = await loadSettings({ configFile: values.config, apiUrl: values["api-url"], signIn: values["sign-in"] });
  const api = apiClient(settings);
  if (command === "list") return { output: formatList(issue, await api.list(issue)), code: 0 };
  return { output: await add(api, request), code: 0 };
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === SCRIPT) {
  main(process.argv.slice(2)).then(({ output, code }) => {
    console.log(output);
    process.exitCode = code;
  }, error => {
    const known = error instanceof CommandError || error instanceof TokenError;
    console.error(`subspace_evidence: ${known ? error.message : error.stack}`);
    // 3: the outcome of a write is unknown, and running the same command again finishes it.
    process.exitCode = error instanceof UncertainError ? 3 : 1;
  });
}
