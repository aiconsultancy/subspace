import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MERMAID_CACHE_LIMIT,
  clearMermaidCache,
  renderMermaid,
} from "./mermaid-renderer.ts";

interface RenderRequest {
  readonly source: string;
  readonly theme: string;
}

interface FakeSandbox {
  readonly frameCount: () => number;
  readonly requests: RenderRequest[];
  setHandler: (
    handler: (
      request: RenderRequest,
      reply: (payload: unknown) => void,
    ) => void,
  ) => void;
  stop: () => void;
}

function defaultReply(
  request: RenderRequest,
  reply: (payload: unknown) => void,
) {
  reply({
    svg: `<svg><title>${request.theme}:${request.source}</title></svg>`,
    title: `${request.theme}:${request.source}`,
    description: "",
  });
}

function installFakeSandbox(): FakeSandbox {
  let frames = 0;
  const requests: RenderRequest[] = [];
  const ports: MessagePort[] = [];
  let handler = defaultReply;

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof HTMLIFrameElement)) continue;

        frames += 1;

        const { port1, port2 } = new MessageChannel();

        ports.push(port1);
        port1.addEventListener(
          "message",
          (event: MessageEvent<unknown>) => {
            const request = event.data as RenderRequest;

            requests.push(request);
            handler(request, (payload) => {
              port1.postMessage(payload);
            });
          },
          { once: true },
        );
        port1.start();

        queueMicrotask(() => {
          globalThis.dispatchEvent(
            new MessageEvent("message", {
              data: "mermaid-ready",
              origin: "null",
              source: node.contentWindow,
              ports: [port2],
            }),
          );
        });
      }
    }
  });

  observer.observe(document.body, { childList: true });

  return {
    frameCount: () => frames,
    requests,
    setHandler(next) {
      handler = next;
    },
    stop() {
      observer.disconnect();

      for (const port of ports) port.close();
    },
  };
}

describe("renderMermaid", () => {
  let sandbox: FakeSandbox;
  let originalDecode: PropertyDescriptor | undefined;

  beforeEach(() => {
    clearMermaidCache();
    sandbox = installFakeSandbox();
    originalDecode = Object.getOwnPropertyDescriptor(
      HTMLImageElement.prototype,
      "decode",
    );
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: async () => undefined,
    });
  });

  afterEach(() => {
    sandbox.stop();
    clearMermaidCache();

    if (originalDecode === undefined) {
      Reflect.deleteProperty(HTMLImageElement.prototype, "decode");
    } else {
      Object.defineProperty(
        HTMLImageElement.prototype,
        "decode",
        originalDecode,
      );
    }
  });

  it("isolates each cache-miss diagram in its own fresh sandboxed iframe and serves cache hits without booting another", async () => {
    const controller = new AbortController();

    const first = await renderMermaid(
      "graph TD\nA-->B",
      "dark",
      controller.signal,
    );

    const second = await renderMermaid(
      "graph TD\nB-->C",
      "dark",
      controller.signal,
    );

    const cached = await renderMermaid(
      "graph TD\nA-->B",
      "dark",
      controller.signal,
    );

    expect(sandbox.frameCount()).toBe(2);
    expect(sandbox.requests).toHaveLength(2);
    expect(first?.title).toBe("dark:graph TD\nA-->B");
    expect(second?.title).toBe("dark:graph TD\nB-->C");
    expect(cached).toStrictEqual(first);
  });

  it("keeps dark and light themes separate in the cache", async () => {
    const controller = new AbortController();

    const dark = await renderMermaid(
      "graph TD\nA-->B",
      "dark",
      controller.signal,
    );

    const light = await renderMermaid(
      "graph TD\nA-->B",
      "light",
      controller.signal,
    );

    expect(sandbox.frameCount()).toBe(2);
    expect(sandbox.requests).toHaveLength(2);
    expect(dark?.title).toBe("dark:graph TD\nA-->B");
    expect(light?.title).toBe("light:graph TD\nA-->B");
  });

  it("evicts the least recently used entry once the cache reaches its bound", async () => {
    const controller = new AbortController();

    for (let i = 0; i < MERMAID_CACHE_LIMIT; i++) {
      await renderMermaid(`graph TD\nA-->N${i}`, "dark", controller.signal);
    }

    // Touch entry 0 so entry 1 becomes the least recently used.
    await renderMermaid("graph TD\nA-->N0", "dark", controller.signal);
    expect(sandbox.requests).toHaveLength(MERMAID_CACHE_LIMIT);

    // Inserting one more diagram evicts entry 1, not entry 0.
    await renderMermaid("graph TD\nA-->EXTRA", "dark", controller.signal);
    expect(sandbox.requests).toHaveLength(MERMAID_CACHE_LIMIT + 1);

    await renderMermaid("graph TD\nA-->N0", "dark", controller.signal);
    expect(sandbox.requests).toHaveLength(MERMAID_CACHE_LIMIT + 1);

    await renderMermaid("graph TD\nA-->N1", "dark", controller.signal);
    expect(sandbox.requests).toHaveLength(MERMAID_CACHE_LIMIT + 2);
  });

  it("aborts an in-flight render immediately on clearMermaidCache without hanging or repopulating the cache", async () => {
    const controller = new AbortController();

    const decodeStarted = Promise.withResolvers<void>();
    const decodeRelease = Promise.withResolvers<void>();

    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: async () => {
        decodeStarted.resolve();
        await decodeRelease.promise;
      },
    });

    const pending = renderMermaid(
      "graph TD\nA-->SLOW",
      "dark",
      controller.signal,
    );

    // Wait for image.decode() to start.
    await decodeStarted.promise;

    // Sign-out / access reset while decode is in flight.
    clearMermaidCache();
    decodeRelease.resolve();

    const result = await pending;

    expect(result).toBeNull();

    // Subsequent render must miss the cache (the stale decode must not have repopulated it).
    Object.defineProperty(HTMLImageElement.prototype, "decode", {
      configurable: true,
      value: async () => undefined,
    });

    const afterReset = await renderMermaid(
      "graph TD\nA-->SLOW",
      "dark",
      controller.signal,
    );

    expect(afterReset?.title).toBe("dark:graph TD\nA-->SLOW");
    expect(sandbox.requests).toHaveLength(2);
  });

  it("aborts a hanging iframe immediately when clearMermaidCache is called", async () => {
    sandbox.setHandler(() => {
      // Never reply; clearMermaidCache must settle the render immediately.
      queueMicrotask(() => {
        clearMermaidCache();
      });
    });

    const result = await renderMermaid(
      "graph TD\nA-->HANG",
      "dark",
      new AbortController().signal,
    );

    expect(result).toBeNull();
    expect(document.body.querySelectorAll("iframe")).toHaveLength(0);
  });
});
