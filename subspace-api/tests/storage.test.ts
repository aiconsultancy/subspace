import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storage } from "../src/storage";
import { trackerState } from "../src/trackers";

test("tracker workflow derives the earliest open state and handles terminal children", () => {
  expect(trackerState([])).toBe("backlog");
  expect(trackerState(["unstarted", "backlog", "triage"])).toBe("triage");
  expect(trackerState(["duplicate", "canceled"])).toBe("canceled");
  expect(trackerState(["duplicate", "completed"])).toBe("completed");
  expect(trackerState(["backlog", "completed"])).toBe("started");
});

test("S3-compatible storage writes, reads and deletes using signed local requests", async () => {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const signed =
        url.searchParams.get("X-Amz-Algorithm") === "AWS4-HMAC-SHA256" ||
        request.headers.get("Authorization")?.startsWith("AWS4-HMAC-SHA256 ");
      if (!signed) return new Response(null, { status: 403 });
      const key = url.pathname;
      switch (request.method) {
        case "PUT":
          if (key.endsWith("/refused")) return new Response(null, { status: 403 });
          const bytes = new Uint8Array(await request.arrayBuffer());
          if (key.endsWith("/unavailable")) return new Response(null, { status: 503 });
          if (key.endsWith("/paused")) {
            reading.resolve();
            await release.promise;
          }
          objects.set(key, bytes);
          if (key.endsWith("/paused")) committed.resolve();
          return new Response(null, { status: 200, headers: { ETag: '"example"' } });
        case "GET": {
          const body = objects.get(key);
          return body ? new Response(body) : new Response(null, { status: 404 });
        }
        case "DELETE":
          objects.delete(key);
          return new Response(null, { status: 204 });
        default:
          return new Response(null, { status: 405 });
      }
    },
  });
  try {
    const store = storage({
      STORAGE_DRIVER: "s3",
      S3_BUCKET: "subspace-example",
      S3_ENDPOINT: server.url.href,
      S3_REGION: "us-east-1",
      S3_ACCESS_KEY_ID: "example",
      S3_SECRET_ACCESS_KEY: crypto.randomUUID(),
    });
    const bytes = new TextEncoder().encode("Object content");
    expect(await store.put("example", bytes, new Date(Date.now() + 10_000))).toBe("written");
    expect(await store.get("example")).toEqual(bytes);
    expect(await store.get("example", new AbortController().signal)).toEqual(bytes);
    await expect(store.get("example", AbortSignal.abort())).rejects.toThrow();
    await store.delete("example");
    expect(objects.size).toBe(0);
    expect(await store.put("expired", bytes, new Date(0))).toBe("refused");
    expect(await store.put("refused", bytes)).toBe("refused");
    expect(await store.put("unavailable", bytes)).toBe("unknown");
    const pending = store.put("paused", bytes, new Date(Date.now() + 250));
    expect(await pending).toBe("unknown");
    await reading.promise;
    await store.delete("paused");
    expect(objects.size).toBe(0);
    release.resolve();
    await committed.promise;
    expect(await store.get("paused")).toEqual(bytes);
    await server.stop(true);
    expect(await store.put("disconnected", bytes)).toBe("unknown");
  } finally {
    release.resolve();
    server.stop(true);
  }
});

test("local storage does not create a blob for an expired write lease", async () => {
  const directory = await mkdtemp(join(tmpdir(), "expired-blob-"));
  const store = storage({ STORAGE_PATH: directory });
  try {
    expect(await store.put("expired", Uint8Array.of(1), new Date(0))).toBe("refused");
    expect(await readdir(directory)).toEqual([]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("local storage falls back to copying when hard links are unavailable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "copy-blob-"));
  const link = spyOn(fs, "linkSync").mockImplementation(() => {
    throw Object.assign(new Error("Unsupported hard link"), { code: "ENOTSUP" });
  });
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const store = storage({ STORAGE_PATH: directory });
    expect(await store.put("example", Uint8Array.of(1))).toBe("written");
    expect(await store.put("example", Uint8Array.of(2))).toBe("refused");
    expect(await store.get("example")).toEqual(Uint8Array.of(1));
    expect(await readdir(directory)).toEqual(["example"]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining("exclusive copy"), "ENOTSUP");
  } finally {
    link.mockRestore();
    warning.mockRestore();
    await rm(directory, { recursive: true, force: true });
  }
});
