import { afterEach, describe, expect, it, vi } from "vitest";

import { answerInPage, installInPageApi, isForApi } from "./in-page-api.ts";
import { readOnlySentence } from "./read-only.ts";

const network = globalThis.fetch;
const { origin } = globalThis.location;
const api = `${origin}/api/v1`;
const signedIn = { headers: { Authorization: "Bearer mock-admin" } };

describe("isForApi", () => {
  it.each([
    ["https://app.example.com/api/v1/me", true],
    ["https://app.example.com/config.json", true],
    ["https://app.example.com/health", true],
    ["https://app.example.com/subspace/demo/theme-init.js", false],
    ["https://app.example.com/subspace/demo/config.json", false],
    ["https://app.example.com/apical", false],
    ["https://other.example.com/api/v1/me", false],
  ])("%s: %s", (url, expected) => {
    expect(isForApi(url, "https://app.example.com")).toBe(expected);
  });
});

describe("answerInPage", () => {
  it("answers a read and refuses a write", async () => {
    const read = await answerInPage(new Request(`${api}/me`, signedIn));

    const write = await answerInPage(
      new Request(`${api}/issues/PLAT-31/comments`, {
        ...signedIn,
        method: "POST",
        body: "{}",
      }),
    );

    expect(read.status).toBe(200);
    await expect(write.json()).resolves.toMatchObject({
      detail: readOnlySentence,
    });
  });

  it("rejects a request that was already abandoned, as fetch does", async () => {
    await expect(
      answerInPage(
        new Request(`${api}/me`, { ...signedIn, signal: AbortSignal.abort() }),
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("streams live updates until the request is abandoned", async () => {
    const abandoned = new AbortController();

    const response = await answerInPage(
      new Request(`${api}/updates?project=PLAT`, {
        ...signedIn,
        signal: abandoned.signal,
      }),
    );

    const reader = response.body
      ?.pipeThrough(new TextDecoderStream())
      .getReader();

    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    await expect(reader?.read()).resolves.toMatchObject({
      done: false,
      value: expect.stringContaining("event: ready"),
    });

    const next = reader?.read();

    abandoned.abort();

    await expect(next).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("installInPageApi", () => {
  afterEach(() => {
    globalThis.fetch = network;
  });

  it("answers the API and leaves everything else to the network", async () => {
    const outside = vi.fn<typeof fetch>(async () => new Response("outside"));

    globalThis.fetch = outside;
    installInPageApi();

    const config = await fetch(`${origin}/config.json`);

    await expect(config.json()).resolves.toMatchObject({ version: 1 });
    expect(outside).not.toHaveBeenCalled();

    const other = await fetch("https://example.com/file.txt");

    await expect(other.text()).resolves.toBe("outside");
    expect(outside).toHaveBeenCalledTimes(1);
  });
});
