import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  /** The address of each frame, as the page set it. */
  readonly addresses: (string | null)[];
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
  const addresses: (string | null)[] = [];
  const requests: RenderRequest[] = [];
  const ports: MessagePort[] = [];
  let handler = defaultReply;

  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        if (!(node instanceof HTMLIFrameElement)) continue;

        frames += 1;
        addresses.push(node.getAttribute("src"));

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
    addresses,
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
    vi.unstubAllEnvs();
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

  it("loads its frame from the folder the app is served from", async () => {
    const { signal } = new AbortController();

    await renderMermaid("graph TD\nA-->B", "dark", signal);
    vi.stubEnv("BASE_URL", "/subspace/demo/");
    await renderMermaid("graph TD\nB-->C", "dark", signal);

    expect(sandbox.addresses).toStrictEqual([
      "/assets/mermaid/index.html",
      "/subspace/demo/assets/mermaid/index.html",
    ]);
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

  it("aborts an in-flight decode immediately on clearMermaidCache and unblocks the queue", async () => {
    const controller = new AbortController();

    const decodeStarted = Promise.withResolvers<void>();
    const decodeRelease = Promise.withResolvers<void>();

    const decodeSpy = vi
      .spyOn(HTMLImageElement.prototype, "decode")
      .mockImplementationOnce(async () => {
        decodeStarted.resolve();
        await decodeRelease.promise;
      })
      .mockResolvedValue(undefined);

    const first = renderMermaid(
      "graph TD\nA-->SLOW",
      "dark",
      controller.signal,
    );

    const queuedBeforeReset = renderMermaid(
      "graph TD\nA-->QUEUED",
      "dark",
      controller.signal,
    );

    await decodeStarted.promise;

    // Sign-out / access reset while decode is in flight and another diagram is queued.
    clearMermaidCache();

    // Both the active decode and the pre-reset queued diagram must settle to null
    // BEFORE the hung decode promise ever resolves.
    const [firstResult, queuedResult] = await Promise.all([
      first,
      queuedBeforeReset,
    ]);

    expect(firstResult).toBeNull();
    expect(queuedResult).toBeNull();

    // A fresh post-reset render completes even while the old decode is still hung.
    const afterReset = await renderMermaid(
      "graph TD\nA-->SLOW",
      "dark",
      controller.signal,
    );

    expect(afterReset?.title).toBe("dark:graph TD\nA-->SLOW");
    expect(sandbox.requests).toHaveLength(2);

    decodeRelease.resolve();
    decodeSpy.mockRestore();
  });

  it("aborts a hanging iframe immediately when clearMermaidCache or component signal aborts", async () => {
    sandbox.setHandler(() => {
      queueMicrotask(() => {
        clearMermaidCache();
      });
    });

    const resetResult = await renderMermaid(
      "graph TD\nA-->HANG",
      "dark",
      new AbortController().signal,
    );

    expect(resetResult).toBeNull();
    expect(document.body.querySelectorAll("iframe")).toHaveLength(0);

    const controller = new AbortController();

    sandbox.setHandler(() => {
      queueMicrotask(() => {
        controller.abort();
      });
    });

    const abortedResult = await renderMermaid(
      "graph TD\nA-->COMPONENT_ABORT",
      "dark",
      controller.signal,
    );

    expect(abortedResult).toBeNull();
    expect(document.body.querySelectorAll("iframe")).toHaveLength(0);
  });
});
