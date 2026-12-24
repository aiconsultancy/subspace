import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { doctor, entryKey, formatDoctor, imageInfo, imageKey, main } from "../bin/subspace_evidence.mjs";

const SCRIPT = fileURLToPath(new URL("../bin/subspace_evidence.mjs", import.meta.url));
const ISSUE_ID = "00000000-0000-4000-8000-000000000146";
const PR = "https://github.com/example/app/pull/7";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const TOKEN = "dev-fixture-token";

/** A PNG header of the given size; the bytes after it make each picture distinct. */
function png(width, height, seed = "") {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header);
  header.writeUInt32BE(13, 8);
  header.write("IHDR", 12, "latin1");
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.from(seed)]);
}

const sha = bytes => createHash("sha256").update(bytes).digest("hex");

/**
 * The API's evidence routes in memory, with the retry rules the API has: entry keys per caller,
 * screenshot keys per entry, a replay answers 201 with the first result, and a removed record's key
 * answers 410. `faults` changes the next matching request's answer.
 */
function fakeApi(guardedActorId) {
  const entries = new Map();
  const entryKeys = new Map();
  const imageKeys = new Map();
  const requests = [];
  const faults = [];
  let clock = 0;
  const live = entry => ({ ...entry, media: entry.media.filter(image => !image.removed).map(({ removed, ...image }) => image) });
  // An upload's answer: the screenshot, with the entry's media collection and its revision.
  const uploaded = ({ removed, ...image }, entry) => ({ ...image, mediaRevision: entry.mediaRevision, media: live(entry).media });
  const problem = (status, type = "about:blank", detail = "") => ({ status, body: { type, status, detail } });

  async function handle(method, path, headers, body) {
    if (method === "POST" && path === "/api/v1/auth/dev/token") return { status: 200, body: { accessToken: TOKEN, expiresIn: 3600 } };
    if (headers.authorization !== `Bearer ${TOKEN}`) return problem(401);
    const url = new URL(path, "http://api.test");
    const parts = url.pathname.split("/").slice(3).map(decodeURIComponent);
    if (parts[0] !== "issues" || !["SUB-146", ISSUE_ID].includes(parts[1])) return problem(404);
    if (parts.length === 2 && method === "GET") return { status: 200, body: { id: ISSUE_ID, identifier: "SUB-146" } };
    if (parts[2] !== "evidence") return problem(404);
    if (parts.length === 3 && method === "GET") {
      const items = [...entries.values()].filter(entry => !entry.removed).reverse().map(live);
      return { status: 200, body: { items, nextCursor: null, guardedActorId } };
    }
    if ((parts.length === 3 || parts[3] === "for-pr") && method === "POST") {
      const input = JSON.parse(body.toString());
      if (input.idempotencyKey && entryKeys.has(input.idempotencyKey)) {
        const earlier = entries.get(entryKeys.get(input.idempotencyKey));
        return earlier.removed ? problem(410, "urn:subspace:problem:evidence-removed") : { status: 201, body: live(earlier) };
      }
      const entry = { id: randomUUID(), issueId: ISSUE_ID, title: input.title, note: input.note ?? null,
        pullRequestUrl: input.pullRequestUrl ?? null, commitSha: input.commitSha ?? null, media: [],
        mediaRevision: 0, version: 1, createdAt: String(clock++) };
      entries.set(entry.id, entry);
      if (input.idempotencyKey) entryKeys.set(input.idempotencyKey, entry.id);
      return { status: 201, body: live(entry) };
    }
    const entry = entries.get(parts[3]);
    if (!entry || entry.removed) return problem(404);
    if (parts.length === 4 && method === "GET") return { status: 200, body: live(entry) };
    if (parts.length === 4 && method === "PATCH") {
      const { version, ...change } = JSON.parse(body.toString());
      if (version !== entry.version) return { status: 409, body: { status: 409, currentVersion: entry.version } };
      Object.assign(entry, change, { version: entry.version + 1 });
      return { status: 200, body: live(entry) };
    }
    if (parts.length === 5 && parts[4] === "remove" && method === "POST") {
      if (JSON.parse(body.toString()).version !== entry.version) return problem(409);
      entry.removed = true;
      return { status: 200, body: live(entry) };
    }
    if (parts.length === 5 && parts[4] === "images" && method === "POST") {
      const form = await new Request("http://api.test", { method, headers: { "content-type": headers["content-type"] }, body }).formData();
      const file = form.get("file");
      const key = form.get("idempotencyKey");
      const scoped = `${entry.id}:${key}`;
      if (key && imageKeys.has(scoped)) {
        const earlier = entry.media.find(image => image.id === imageKeys.get(scoped));
        if (earlier.removed) return problem(410, "urn:subspace:problem:evidence-removed");
        return { status: 201, body: uploaded(earlier, entry) };
      }
      if (entry.media.filter(image => !image.removed).length >= 12) return problem(409);
      const bytes = Buffer.from(await file.arrayBuffer());
      const image = { id: randomUUID(), fileName: file.name, contentType: file.type, sizeBytes: bytes.length,
        sha256: sha(bytes), url: `/images/${entry.id}`, idempotencyKey: key };
      entry.media.push(image);
      entry.mediaRevision += 1;
      if (key) imageKeys.set(scoped, image.id);
      return { status: 201, body: uploaded(image, entry) };
    }
    if (parts.length === 7 && parts[4] === "images" && parts[6] === "remove" && method === "POST") {
      const image = entry.media.find(candidate => candidate.id === parts[5] && !candidate.removed);
      if (!image) return problem(404);
      image.removed = true;
      entry.mediaRevision += 1;
      return { status: 200, body: live(entry) };
    }
    return problem(404);
  }

  const server = createServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const request = { method: incoming.method, path: incoming.url, headers: incoming.headers };
    requests.push(request);
    const fault = faults.findIndex(candidate => candidate.method === incoming.method && candidate.match.test(incoming.url));
    const chosen = fault === -1 ? undefined : faults.splice(fault, 1)[0];
    // Another writer acting just before this request is handled.
    if (chosen?.before) chosen.before();
    if (chosen?.status) {
      outgoing.writeHead(chosen.status, { "Content-Type": "application/json", ...(chosen.headers ?? {}) });
      outgoing.end(JSON.stringify({ status: chosen.status, type: chosen.type ?? "about:blank", detail: "refused by the test" }));
      return;
    }
    const reply = await handle(incoming.method, incoming.url, incoming.headers, body);
    // A lost reply: the API acted, but the caller never hears about it.
    if (chosen?.drop) {
      incoming.socket.destroy();
      return;
    }
    outgoing.writeHead(reply.status, { "Content-Type": "application/json" });
    outgoing.end(JSON.stringify(reply.body));
  });
  return { server, entries, requests, faults, live: () => [...entries.values()].filter(entry => !entry.removed).map(live) };
}

async function fixture(t, guardedActorId) {
  const api = fakeApi(guardedActorId);
  api.server.listen(0, "127.0.0.1");
  await once(api.server, "listening");
  t.after(() => new Promise(resolve => {
    api.server.closeAllConnections();
    api.server.close(resolve);
  }));
  const home = await realpath(await mkdtemp(join(tmpdir(), "subspace-evidence-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("SUBSPACE_") && !/proxy/i.test(name)));
  Object.assign(env, { SUBSPACE_HOME: home, SUBSPACE_API_URL: `http://127.0.0.1:${api.server.address().port}`,
    SUBSPACE_IDENTITY_PROVIDER: "dev" });
  const file = async (name, bytes) => {
    const path = join(home, name);
    await writeFile(path, bytes);
    return path;
  };
  const run = args => new Promise(resolve => {
    execFile(process.execPath, [SCRIPT, ...args], { env, cwd: home }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code : 0, stdout, stderr }));
  });
  return { api, home, file, run };
}

const evidenceArgs = (images, extra = []) =>
  ["add", "--issue", "SUB-146", "--pr", PR, "--commit", COMMIT, "--title", "Settings shows the picker",
    ...images.flatMap(image => ["--image", image]), ...extra];
/** Matches the nth screenshot upload from now on. */
function nthUpload(n) {
  let seen = 0;
  return { test: path => /\/images$/.test(path) && ++seen === n };
}
const uploads = api => api.requests.filter(request => request.method === "POST" && /\/images$/.test(request.path));

describe("add", () => {
  test("adds one entry with its screenshots, through the entry's own routes", async t => {
    const { api, file, run } = await fixture(t);
    const card = await file("review.png", png(1600, 900, "card"));
    const result = await run(evidenceArgs([card], ["--note", "**On behalf of George (Model 1):** Checks pass."]));
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^added evidence .* with 1 screenshot/);
    const [entry] = api.live();
    assert.equal(entry.pullRequestUrl, PR);
    assert.equal(entry.commitSha, COMMIT);
    assert.match(entry.note, /^\*\*On behalf of George/);
    assert.deepEqual(entry.media.map(image => image.fileName), ["review.png"]);
    // Every request had its own token, and none went to the issue's images or attachments.
    for (const request of api.requests.filter(request => !request.path.startsWith("/api/v1/auth/"))) {
      assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
      assert.match(request.path, /^\/api\/v1\/issues\/SUB-146(\/evidence.*)?$/);
    }
  });

  test("updates the entry for the same pull request, keeping unchanged images and removing dropped ones", async t => {
    const { api, file, run } = await fixture(t);
    const [before, kept, after] = await Promise.all([
      file("before.png", png(800, 600, "before")), file("kept.png", png(800, 600, "kept")), file("after.png", png(800, 600, "after")),
    ]);
    assert.equal((await run(evidenceArgs([before, kept]))).code, 0);
    const moved = "fedcba9876543210fedcba9876543210fedcba98";
    const result = await run(["add", "--issue", "SUB-146", "--pr", PR, "--commit", moved, "--title", "Retaken",
      "--image", kept, "--image", after]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^updated evidence .*: kept 1, uploaded 1, removed 1/);
    const entries = api.live();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].title, "Retaken");
    assert.equal(entries[0].commitSha, moved);
    assert.deepEqual(entries[0].media.map(image => image.fileName), ["kept.png", "after.png"]);
    assert.equal(uploads(api).length, 3);
  });

  test("a repeated run changes nothing", async t => {
    const { api, file, run } = await fixture(t);
    const card = await file("review.png", png(640, 480, "card"));
    assert.equal((await run(evidenceArgs([card]))).code, 0);
    const writes = api.requests.filter(request => request.method !== "GET").length;
    const again = await run(evidenceArgs([card]));
    assert.equal(again.code, 0, again.stderr);
    assert.match(again.stdout, /^unchanged evidence/);
    assert.equal(api.requests.filter(request => request.method !== "GET").length, writes);
    assert.equal(api.live().length, 1);
  });

  test("a guarded save with a lost reply preserves exit status 3", async t => {
    const { api, run } = await fixture(t, randomUUID());
    api.faults.push({ method: "POST", match: /evidence\/for-pr$/, status: 504 });
    const result = await run(evidenceArgs([]));
    assert.equal(result.code, 3);
    assert.match(result.stderr, /may or may not have happened.*Inspect the entry/s);
  });

  test("a guarded upload still in progress returns 3 and identifies the entry", async t => {
    const { api, file, run } = await fixture(t, randomUUID());
    const card = await file("review.png", png(640, 480, "card"));
    api.faults.push({ method: "POST", match: /\/images$/, status: 409, type: "urn:subspace:problem:upload-in-progress" });
    const result = await run(evidenceArgs([card]));
    assert.equal(result.code, 3, result.stderr);
    assert.match(result.stderr, /still in progress.*Inspect the entry/s);
    assert.ok(result.stderr.includes(api.live()[0].id));
  });

  test("a retry after lost replies leaves one entry with one copy of each image", async t => {
    const { api, file, run } = await fixture(t);
    const card = await file("review.png", png(640, 480, "card"));
    api.faults.push({ method: "POST", match: /\/evidence$/, drop: true });
    const lost = await run(evidenceArgs([card], ["--note", "first"]));
    assert.equal(lost.code, 3);
    assert.match(lost.stderr, /may or may not have happened.*Run the same command again/s);
    // The entry was made without a pull request this time, so only its retry key finds it again.
    const noPr = ["add", "--issue", "SUB-146", "--title", "No pull request", "--image", card];
    api.faults.push({ method: "POST", match: /\/images$/, drop: true });
    assert.equal((await run(noPr)).code, 3);
    const retried = await run(noPr);
    assert.equal(retried.code, 0, retried.stderr);
    const retriedPr = await run(evidenceArgs([card], ["--note", "first"]));
    assert.equal(retriedPr.code, 0, retriedPr.stderr);
    const entries = api.live();
    assert.equal(entries.length, 2);
    for (const entry of entries) assert.equal(entry.media.length, 1);
    assert.equal(api.entries.size, 2);
  });

  const removals = api => api.requests.filter(request => request.method === "POST" && /\/remove$/.test(request.path));

  test("a failed upload on a new entry keeps the entry, and running again finishes it", async t => {
    const { api, file, run } = await fixture(t);
    const [one, two] = await Promise.all([file("one.png", png(10, 10, "1")), file("two.png", png(10, 10, "2"))]);
    api.faults.push({ method: "POST", match: nthUpload(2), status: 500 });
    const result = await run(evidenceArgs([one, two]));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /two\.png failed with HTTP 500.*Entry .* was added\. 1 screenshot of this run is on entry/s);
    assert.match(result.stderr, /Nothing was undone\. Run the same command again/);
    assert.deepEqual(removals(api), []);
    assert.deepEqual(api.live().map(entry => entry.media.map(image => image.fileName)), [["one.png"]]);
    assert.equal((await run(evidenceArgs([one, two]))).code, 0);
    assert.deepEqual(api.live().map(entry => entry.media.map(image => image.fileName)), [["one.png", "two.png"]]);
  });

  test("a failed update removes nothing, so a screenshot another run shares stays", async t => {
    const { api, file, run } = await fixture(t);
    const [old, first, second] = await Promise.all([
      file("old.png", png(10, 10, "old")), file("first.png", png(10, 10, "first")), file("second.png", png(10, 10, "second")),
    ]);
    assert.equal((await run(evidenceArgs([old]))).code, 0);
    const [before] = api.live();
    api.faults.push({ method: "POST", match: nthUpload(2), status: 500 });
    const args = ["add", "--issue", "SUB-146", "--pr", PR, "--title", "Changed", "--image", first, "--image", second];
    const result = await run(args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /1 screenshot of this run is on entry .*Nothing was undone/s);
    assert.deepEqual(removals(api), []);
    const [after] = api.live();
    // The text waits for every screenshot, and the old screenshot stays until then.
    assert.equal(after.title, before.title);
    assert.equal(after.version, before.version);
    assert.deepEqual(after.media.map(image => image.fileName), ["old.png", "first.png"]);
    assert.equal((await run(args)).code, 0);
    assert.deepEqual(api.live()[0].media.map(image => image.fileName), ["first.png", "second.png"]);
  });

  test("a stale version keeps this run's uploads and the old screenshots", async t => {
    const { api, file, run } = await fixture(t);
    const [old, fresh] = await Promise.all([file("old.png", png(10, 10, "old")), file("fresh.png", png(10, 10, "fresh"))]);
    assert.equal((await run(evidenceArgs([old]))).code, 0);
    api.faults.push({ method: "PATCH", match: /evidence\//, status: 409 });
    const result = await run(["add", "--issue", "SUB-146", "--pr", PR, "--title", "Changed", "--image", fresh]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /changed by someone else meanwhile.*Nothing was undone/s);
    assert.deepEqual(removals(api), []);
    assert.deepEqual(api.live()[0].media.map(image => image.fileName), ["old.png", "fresh.png"]);
  });

  test("an edit overtaken by another writer keeps their work and does not advise running it again", async t => {
    const { api, file, run } = await fixture(t);
    const [old, fresh] = await Promise.all([file("old.png", png(10, 10, "old")), file("fresh.png", png(10, 10, "fresh"))]);
    assert.equal((await run(evidenceArgs([old]))).code, 0);
    const [{ id }] = api.live();
    // The other writer saves a new title and adds a screenshot after this run read the entry.
    api.faults.push({ method: "PATCH", match: /evidence\//, before: () => {
      const entry = api.entries.get(id);
      entry.title = "Winner's title";
      entry.version += 1;
      entry.media.push({ id: randomUUID(), fileName: "winner.png", contentType: "image/png", sizeBytes: 1,
        sha256: sha(Buffer.from("winner")), url: `/images/${id}` });
      entry.mediaRevision += 1;
    } });
    const result = await run(["add", "--issue", "SUB-146", "--pr", PR, "--title", "Loser's title", "--image", fresh]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /changed by someone else meanwhile/);
    assert.match(result.stderr, /Do not run this command again as it is: first read entry .* and the pull request's current head/);
    assert.doesNotMatch(result.stderr, /Run the same command again/);
    assert.deepEqual(removals(api), []);
    const [entry] = api.live();
    assert.equal(entry.title, "Winner's title");
    assert.deepEqual(entry.media.map(image => image.fileName), ["old.png", "fresh.png", "winner.png"]);
  });

  test("an edit with no answer keeps everything and asks for the entry to be read first", async t => {
    const { api, file, run } = await fixture(t);
    const [old, fresh] = await Promise.all([file("old.png", png(10, 10, "old")), file("fresh.png", png(10, 10, "fresh"))]);
    assert.equal((await run(evidenceArgs([old]))).code, 0);
    api.faults.push({ method: "PATCH", match: /evidence\//, drop: true });
    const result = await run(["add", "--issue", "SUB-146", "--pr", PR, "--title", "Changed", "--image", fresh]);
    assert.equal(result.code, 3);
    assert.match(result.stderr, /may or may not have happened.*Do not run this command again as it is/s);
    assert.doesNotMatch(result.stderr, /Run the same command again/);
    assert.deepEqual(removals(api), []);
  });

  test("a picture removed earlier can be added again", async t => {
    const { api, file, run } = await fixture(t);
    const [a, b] = await Promise.all([file("a.png", png(10, 10, "a")), file("b.png", png(10, 10, "b"))]);
    for (const images of [[a, b], [a], [a, b]]) assert.equal((await run(evidenceArgs(images))).code, 0);
    assert.deepEqual(api.live()[0].media.map(image => image.fileName), ["a.png", "b.png"]);
  });

  test("an unclear match refuses to guess", async t => {
    const { api, file, run } = await fixture(t);
    const card = await file("review.png", png(10, 10, "card"));
    for (const title of ["One", "Two"]) {
      assert.equal((await run(["add", "--issue", "SUB-146", "--title", title])).code, 0);
    }
    for (const entry of api.entries.values()) entry.pullRequestUrl = PR;
    const result = await run(evidenceArgs([card]));
    assert.equal(result.code, 1);
    assert.match(result.stderr, /has 2 entries for .* not clear which to update/);
    assert.equal(uploads(api).length, 0);
  });

  test("work with no pull request keeps one entry, found by its title, when the commit moves", async t => {
    const { api, file, run } = await fixture(t);
    const [first, second] = await Promise.all([file("first.png", png(10, 10, "1")), file("second.png", png(10, 10, "2"))]);
    const args = (commit, image) => ["add", "--issue", "SUB-146", "--title", "Local check", "--commit", commit, "--image", image];
    assert.equal((await run(args("aaaaaaa", first))).code, 0);
    const moved = await run(args("bbbbbbb", second));
    assert.equal(moved.code, 0, moved.stderr);
    assert.match(moved.stdout, /^updated evidence .*: kept 0, uploaded 1, removed 1/);
    const entries = api.live();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].commitSha, "bbbbbbb");
    assert.deepEqual(entries[0].media.map(image => image.fileName), ["second.png"]);
    // A different title is different work, and gets an entry of its own.
    assert.equal((await run(["add", "--issue", "SUB-146", "--title", "Other check"])).code, 0);
    assert.equal(api.live().length, 2);
  });

  test("refuses to guess between two entries with no pull request and the same title", async t => {
    const { api, run } = await fixture(t);
    for (const commit of ["aaaaaaa", "bbbbbbb"]) {
      assert.equal((await run(["add", "--issue", "SUB-146", "--title", "Twin", "--commit", commit, "--pr", `${PR}${commit}`])).code, 0);
    }
    for (const entry of api.entries.values()) entry.pullRequestUrl = null;
    const writes = api.requests.filter(request => request.method !== "GET").length;
    const result = await run(["add", "--issue", "SUB-146", "--title", "Twin", "--commit", "ccccccc"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /has 2 entries for "Twin" with no pull request .* not clear which to update/);
    assert.equal(api.requests.filter(request => request.method !== "GET").length, writes);
  });

  test("an entry removed after an earlier run is not added again with the same key", async t => {
    const { api, run } = await fixture(t);
    const args = ["add", "--issue", "SUB-146", "--title", "Once"];
    assert.equal((await run(args)).code, 0);
    for (const entry of api.entries.values()) entry.removed = true;
    const result = await run(args);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /was removed, so it is not added again/);
  });

  test("a redirect fails closed", async t => {
    const { api, run } = await fixture(t);
    api.faults.push({ method: "GET", match: /^\/api\/v1\/issues\/SUB-146$/, status: 307, headers: { Location: "https://elsewhere.example.com/" } });
    const result = await run(["add", "--issue", "SUB-146", "--title", "x"]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /redirect \(HTTP 307\), which this helper never follows/);
    assert.equal(api.requests.filter(request => request.method === "POST" && !request.path.includes("/auth/")).length, 0);
  });
});

describe("checks before sending", () => {
  test("refuses files that are not images, too large or too big on a side, before any request", async t => {
    const { api, file, run } = await fixture(t);
    const cases = [
      [await file("notes.txt", "not an image"), /not a PNG, JPEG, GIF or WebP image/],
      [await file("huge.png", Buffer.concat([png(10, 10), Buffer.alloc(10 * 1024 * 1024)])), /larger than 10 MiB/],
      [await file("wide.png", png(4097, 10)), /4097 x 10 px is over 4096 px/],
      [join(tmpdir(), "subspace-evidence-missing", "missing.png"), /no such file/],
    ];
    for (const [path, message] of cases) {
      const result = await run(["add", "--issue", "SUB-146", "--title", "x", "--image", path]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, message);
    }
    assert.equal(api.requests.length, 0);
  });

  test("reads the dimensions of each format", () => {
    const gif = Buffer.from("GIF89a\x20\x03\x58\x02", "latin1");
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0x58, 0x03, 0x20, 0x03]);
    const webp = Buffer.alloc(30);
    webp.write("RIFF", 0, "latin1");
    webp.write("WEBPVP8X", 8, "latin1");
    webp.writeUIntLE(799, 24, 3);
    webp.writeUIntLE(599, 27, 3);
    for (const [bytes, type] of [[png(800, 600), "png"], [gif, "gif"], [jpeg, "jpeg"], [webp, "webp"]]) {
      assert.deepEqual(imageInfo(bytes) && [imageInfo(bytes).type, imageInfo(bytes).width, imageInfo(bytes).height], [type, 800, 600]);
    }
  });

  test("empty and conflicting options are refused, and a blank note clears the note", async t => {
    const { file, run } = await fixture(t);
    for (const [args, message] of [
      [["--title", ""], /--title needs a value/],
      [["--title", "x", "--pr", ""], /--pr needs a value/],
      [["--title", "x", "--commit", " "], /--commit needs a value/],
      [["--title", "x", "--image", ""], /--image needs a file/],
      [["--title", "x", "--note", "a", "--note-file", "n.md"], /--note or --note-file, not both/],
      [["--title", "x", "--pr", "http://example.com/1"], /--pr must be an https URL/],
      [["--title", "x", "--commit", "xyz"], /--commit must be 7 to 64/],
    ]) {
      const result = await run(["add", "--issue", "SUB-146", ...args]);
      assert.equal(result.code, 1, args.join(" "));
      assert.match(result.stderr, message);
    }
    const spec = await file("review.json", JSON.stringify({ title: "From the spec", description: "   ", issue: "SUB-146",
      pullRequest: PR, commit: COMMIT, panels: [] }));
    const { api, run: again } = await fixture(t);
    const result = await again(["add", "--spec", spec]);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual([api.live()[0].title, api.live()[0].note, api.live()[0].pullRequestUrl], ["From the spec", null, PR]);
  });
});

describe("retry keys", () => {
  test("depend on the issue, the pull request or title and the commit, and on the entry and file", () => {
    const base = { title: "A", pullRequestUrl: PR, commitSha: COMMIT };
    assert.equal(entryKey(ISSUE_ID, base), entryKey(ISSUE_ID, { ...base, title: "B" }));
    assert.notEqual(entryKey(ISSUE_ID, base), entryKey(ISSUE_ID, { ...base, commitSha: "abcdef0" }));
    assert.notEqual(entryKey(ISSUE_ID, { ...base, pullRequestUrl: null }), entryKey(ISSUE_ID, { ...base, pullRequestUrl: null, title: "B" }));
    assert.match(entryKey(ISSUE_ID, base), /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/);
    assert.notEqual(imageKey("e", "s"), imageKey("e", "s", 3));
  });
});

describe("list", () => {
  test("shows each entry with its pull request, commit and screenshots", async t => {
    const { file, run } = await fixture(t);
    assert.match((await run(["list", "--issue", "SUB-146"])).stdout, /SUB-146 has no evidence/);
    const card = await file("review.png", png(10, 10, "card"));
    assert.equal((await run(evidenceArgs([card]))).code, 0);
    const listed = await run(["list", "--issue", "SUB-146"]);
    assert.match(listed.stdout, new RegExp(`pull request: ${PR}\\n  commit: ${COMMIT}\\n  1 screenshot: review.png`));
  });
});

describe("doctor", () => {
  const LAVAPIPE = { "/usr/share/vulkan/icd.d/lvp_icd.aarch64.json":
    JSON.stringify({ file_format_version: "1.0.1", ICD: { library_path: "libvulkan_lvp.so", api_version: "1.3.0" } }) };
  /** Every lookup stubbed: tools in /bin, files with their text, and Playwright's browsers. */
  const system = (platform, tools, { nodeVersion = "v22.12.0", browsers = [], files = {}, env = {} } = {}) => ({
    platform, nodeVersion, home: "/home/example", env: { PATH: "/bin", ...env },
    isFile: path => Object.hasOwn(files, path)
      || tools.some(tool => path === join("/bin", tool) || path === join("/bin", `${tool}.EXE`)),
    list: path => path.endsWith("ms-playwright") ? browsers
      : Object.keys(files).filter(file => file.startsWith(`${path}/`)).map(file => file.slice(path.length + 1)),
    readFile(path) {
      if (!Object.hasOwn(files, path)) throw Object.assign(new Error("absent"), { code: "ENOENT" });
      return files[path];
    },
  });
  const DESKTOP_TOOLS = ["git", "uv", "Xvfb", "xvfb-run", "dbus-run-session", "xauth"];

  test("passes with Node, git and uv, and checks only the captures asked for", () => {
    const report = doctor([], system("linux", ["git", "uv"]));
    assert.equal(report.ok, true);
    assert.match(formatDoctor(report), /ok {7}uv/);
  });

  test("prints the install command for each missing tool on each OS", () => {
    const missing = platform => formatDoctor(doctor([], system(platform, ["git"])));
    assert.match(missing("darwin"), /missing {2}uv: install with: brew install uv/);
    assert.match(missing("linux"), /missing {2}uv: install with: curl -LsSf https:\/\/astral\.sh\/uv\/install\.sh \| sh/);
    assert.match(missing("win32"), /missing {2}uv: install with: winget install astral-sh\.uv/);
    assert.match(missing("linux"), /Ask the person before running any install command/);
    assert.equal(doctor([], system("linux", ["git", "uv"], { nodeVersion: "v20.10.0" })).ok, false);
  });

  test("checks each capture's prerequisites", () => {
    const linux = doctor(["desktop", "web"], system("linux", ["git", "uv", "Xvfb", "xvfb-run"]));
    assert.equal(linux.ok, false);
    const text = formatDoctor(linux);
    assert.match(text, /missing {2}dbus-run-session: install with: sudo apt-get install dbus-daemon/);
    assert.match(text, /missing {2}xauth: install with: sudo apt-get install xauth/);
    assert.match(text, /missing {2}Playwright's Chromium: install with: pnpm exec playwright install --with-deps chromium/);
    assert.equal(doctor(["desktop", "web"], system("linux", DESKTOP_TOOLS, { browsers: ["chromium-1200"], files: LAVAPIPE })).ok, true);
    assert.equal(doctor(["desktop"], system("darwin", ["git", "uv"])).ok, true);
    assert.match(formatDoctor(doctor(["desktop"], system("win32", ["git", "uv"]))), /does not run on Windows yet \(SUB-155\)/);
    assert.match(formatDoctor(doctor(["ios"], system("linux", ["git", "uv"]))), /iOS capture needs macOS with Xcode/);
    assert.equal(doctor(["ios"], system("darwin", ["git", "uv", "xcrun", "xcodebuild"])).ok, true);
  });

  test("a Linux desktop capture needs a readable Vulkan driver manifest, and only that capture checks it", () => {
    const absent = doctor(["desktop"], system("linux", DESKTOP_TOOLS));
    assert.equal(absent.ok, false);
    assert.match(formatDoctor(absent),
      /missing {2}Vulkan driver manifest: install with: sudo apt-get install libvulkan1 mesa-vulkan-drivers/);
    assert.equal(doctor(["desktop"], system("linux", DESKTOP_TOOLS, { files: LAVAPIPE })).ok, true);
    // /etc and the XDG folders count, and a file that is not a driver manifest does not.
    const etc = { "/etc/vulkan/icd.d/radeon_icd.json": LAVAPIPE["/usr/share/vulkan/icd.d/lvp_icd.aarch64.json"] };
    assert.equal(doctor(["desktop"], system("linux", DESKTOP_TOOLS, { files: etc })).ok, true);
    const user = { "/home/example/.local/share/vulkan/icd.d/own.json": etc["/etc/vulkan/icd.d/radeon_icd.json"] };
    assert.equal(doctor(["desktop"], system("linux", DESKTOP_TOOLS, { files: user })).ok, true);
    const broken = { "/usr/share/vulkan/icd.d/broken.json": "{ not json", "/usr/share/vulkan/icd.d/other.json": "{}" };
    assert.equal(doctor(["desktop"], system("linux", DESKTOP_TOOLS, { files: broken })).ok, false);
    // VK_DRIVER_FILES replaces the search, as it does for the Vulkan loader.
    const override = { env: { VK_DRIVER_FILES: "/opt/example/icd.json" }, files: LAVAPIPE };
    assert.equal(doctor(["desktop"], system("linux", DESKTOP_TOOLS, override)).ok, false);
    assert.equal(doctor(["desktop"], system("linux", DESKTOP_TOOLS,
      { env: { VK_ICD_FILENAMES: "/opt/example/icd.json" }, files: { "/opt/example/icd.json": etc["/etc/vulkan/icd.d/radeon_icd.json"] } })).ok, true);
    // No capture, web, macOS and Windows are as before.
    for (const report of [doctor([], system("linux", ["git", "uv"])), doctor(["web"], system("linux", ["git", "uv"], { browsers: ["chromium-1"] })),
      doctor(["desktop"], system("darwin", ["git", "uv"]))]) {
      assert.equal(report.ok, true);
      assert.doesNotMatch(formatDoctor(report), /Vulkan/);
    }
    assert.doesNotMatch(formatDoctor(doctor(["desktop"], system("win32", ["git", "uv"]))), /Vulkan/);
  });

  test("exits non-zero while something is missing and refuses an unknown capture", async () => {
    assert.equal((await main(["doctor"], system("linux", ["git"]))).code, 1);
    assert.equal((await main(["doctor", "--capture", "web"], system("linux", ["git", "uv"], { browsers: ["chromium-1"] }))).code, 0);
    await assert.rejects(main(["doctor", "--capture", "android"], system("linux", [])), /--capture is desktop, web or ios/);
  });
});
