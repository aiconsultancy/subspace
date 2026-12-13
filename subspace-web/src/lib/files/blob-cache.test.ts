import { describe, expect, it } from "vitest";

import { FileBlobCache } from "./blob-cache.ts";

import type { FileBytes, ObjectUrlFactory } from "./blob-cache.ts";

function fakeUrls() {
  const live = new Set<string>();
  const revoked: string[] = [];
  let next = 0;

  const urls: ObjectUrlFactory = {
    create: () => {
      next += 1;
      const url = `blob:test/${next}`;

      live.add(url);

      return url;
    },
    revoke: (url) => {
      live.delete(url);
      revoked.push(url);
    },
  };

  return { urls, live, revoked };
}

function file(size: number, fileName: string | null = null): FileBytes {
  return { blob: new Blob([new Uint8Array(size)]), fileName };
}

describe("FileBlobCache", () => {
  it("keeps files and returns them", () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });
    const bytes = file(10, "a.txt");

    cache.put("a", bytes);

    expect(cache.get("a")).toBe(bytes);
    expect(cache.byteCount).toBe(10);
    expect(cache.get("missing")).toBeUndefined();
  });

  it("drops the least recently used past the file and byte limits", () => {
    const cache = new FileBlobCache({
      maxFiles: 2,
      maxBytes: 100,
      urls: fakeUrls().urls,
    });

    cache.put("a", file(10));
    cache.put("b", file(10));
    cache.get("a");
    cache.put("c", file(10));

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBeDefined();
    expect(cache.fileCount).toBe(2);

    cache.put("d", file(95));

    expect(cache.fileCount).toBe(1);
    expect(cache.byteCount).toBe(95);
  });

  it("never keeps a file over the single-file limit", () => {
    const cache = new FileBlobCache({ maxFileBytes: 5, urls: fakeUrls().urls });

    cache.put("big", file(6));

    expect(cache.get("big")).toBeUndefined();
    expect(cache.byteCount).toBe(0);
  });

  it("replaces a file under the same key without counting it twice", () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });

    cache.put("a", file(10));
    cache.put("a", file(4));

    expect(cache.byteCount).toBe(4);

    cache.forget("a");

    expect(cache.byteCount).toBe(0);
  });

  it("shares one request between callers and keeps the answer", async () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });
    const answer = Promise.withResolvers<FileBytes>();
    let calls = 0;

    const fetcher = async () => {
      calls += 1;

      return answer.promise;
    };

    const first = cache.load("a", fetcher);
    const second = cache.load("a", fetcher);

    answer.resolve(file(3, "a.txt"));

    await expect(first).resolves.toMatchObject({ fileName: "a.txt" });
    await expect(second).resolves.toMatchObject({ fileName: "a.txt" });
    expect(calls).toBe(1);
    await expect(cache.load("a", fetcher)).resolves.toMatchObject({
      fileName: "a.txt",
    });
    expect(calls).toBe(1);
  });

  it("does not keep a failed request, so the next load tries again", async () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });

    await expect(
      cache.load("a", async () => {
        throw new Error("offline");
      }),
    ).rejects.toThrow("offline");
    await expect(
      cache.load("a", async () => file(1, "again")),
    ).resolves.toMatchObject({
      fileName: "again",
    });
  });

  it("does not keep a fetcher that throws before it starts", async () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });

    await expect(
      cache.load("a", () => {
        throw new Error("no token");
      }),
    ).rejects.toThrow("no token");
    await expect(
      cache.load("a", async () => file(1, "again")),
    ).resolves.toMatchObject({ fileName: "again" });
  });

  it("keeps sharing a newer request when an older one finishes", async () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });
    const old = Promise.withResolvers<FileBytes>();
    const fresh = Promise.withResolvers<FileBytes>();
    let freshCalls = 0;

    const fetchFresh = async () => {
      freshCalls += 1;

      return fresh.promise;
    };

    const before = cache.load("a", async () => old.promise);

    cache.clearAll();

    const after = cache.load("a", fetchFresh);

    old.resolve(file(1, "old"));
    await before;

    const shared = cache.load("a", fetchFresh);

    fresh.resolve(file(2, "fresh"));

    await expect(after).resolves.toMatchObject({ fileName: "fresh" });
    await expect(shared).resolves.toMatchObject({ fileName: "fresh" });
    expect(freshCalls).toBe(1);
  });

  it("answers a request in flight during clearAll but does not keep it", async () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });
    const answer = Promise.withResolvers<FileBytes>();
    const before = cache.load("a", async () => answer.promise);

    cache.clearAll();

    const after = cache.load("a", async () => file(2, "fresh"));

    answer.resolve(file(1, "old"));

    await expect(before).resolves.toMatchObject({ fileName: "old" });
    await expect(after).resolves.toMatchObject({ fileName: "fresh" });
    expect(cache.get("a")?.fileName).toBe("fresh");
  });

  it("does not keep a file whose request was forgotten before it finished", async () => {
    const cache = new FileBlobCache({ urls: fakeUrls().urls });
    const answer = Promise.withResolvers<FileBytes>();
    const pending = cache.load("removed", async () => answer.promise);

    cache.forget("removed");
    answer.resolve(file(1, "removed"));

    await expect(pending).resolves.toMatchObject({ fileName: "removed" });
    expect(cache.get("removed")).toBeUndefined();
  });

  it("shares object URLs between leases and revokes after the last release", () => {
    const { urls, live, revoked } = fakeUrls();
    const cache = new FileBlobCache({ urls });
    const blob = new Blob(["x"]);
    const first = cache.acquireUrl("a", blob);
    const second = cache.acquireUrl("a", blob);

    expect(second.url).toBe(first.url);

    first.release();
    first.release();

    expect(live.has(first.url)).toBe(true);

    second.release();

    expect(revoked).toStrictEqual([first.url]);
    expect(cache.liveUrlCount).toBe(0);
  });

  it("revokes a URL on demand, and a late release leaves a new URL alone", () => {
    const { urls, live } = fakeUrls();
    const cache = new FileBlobCache({ urls });
    const old = cache.acquireUrl("a", new Blob(["x"]));

    cache.revokeUrl("a");

    const renewed = cache.acquireUrl("a", new Blob(["x"]));

    old.release();

    expect(live.has(old.url)).toBe(false);
    expect(live.has(renewed.url)).toBe(true);
  });

  it("forgets every file and revokes every URL on clearAll", () => {
    const { urls, live } = fakeUrls();
    const cache = new FileBlobCache({ urls });

    cache.put("a", file(5));
    cache.acquireUrl("a", new Blob(["x"]));
    cache.acquireUrl("b", new Blob(["y"]));
    cache.clearAll();

    expect(cache.fileCount).toBe(0);
    expect(cache.byteCount).toBe(0);
    expect(cache.liveUrlCount).toBe(0);
    expect(live.size).toBe(0);
  });
});
