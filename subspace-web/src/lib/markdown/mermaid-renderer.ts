import { canRenderMermaid } from "./mermaid-source.ts";

import type { ThemeName } from "@/lib/theme.ts";

const framePath = "/assets/mermaid/index.html";
const renderTimeout = 15_000;
const maxSvgLength = 2_000_000;

async function requestSvg(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>();
  const frame = document.createElement("iframe");

  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("aria-hidden", "true");
  frame.className = "pointer-events-none fixed size-px border-0 opacity-0";
  frame.tabIndex = -1;
  frame.src = framePath;

  let port: MessagePort | undefined;

  const timeout = setTimeout(() => {
    finish(null);
  }, renderTimeout);

  function finish(svg: string | null) {
    clearTimeout(timeout);
    globalThis.removeEventListener("message", ready);
    signal.removeEventListener("abort", abort);
    port?.close();
    frame.remove();
    resolve(svg);
  }

  function abort() {
    finish(null);
  }

  function ready(event: MessageEvent<unknown>) {
    const offeredPort = event.ports[0];

    if (
      event.source !== frame.contentWindow ||
      event.origin !== "null" ||
      event.data !== "mermaid-ready" ||
      offeredPort === undefined
    )
      return;

    globalThis.removeEventListener("message", ready);
    port = offeredPort;
    port.addEventListener(
      "message",
      ({ data }: MessageEvent<unknown>) => {
        finish(
          typeof data === "string" && data.length <= maxSvgLength ? data : null,
        );
      },
      { once: true },
    );
    port.start();
    port.postMessage({ source, theme });
  }

  signal.addEventListener("abort", abort, { once: true });
  globalThis.addEventListener("message", ready);
  document.body.append(frame);

  return promise;
}

// Render one diagram at a time even when several Markdown blocks mount together.
let pending = Promise.resolve();

/** Returns a decoded image URL. The SVG never becomes part of the app DOM. */
export async function renderMermaid(
  source: string,
  theme: ThemeName,
  signal: AbortSignal,
): Promise<string | null> {
  const previous = pending;
  const { promise, resolve } = Promise.withResolvers<void>();

  pending = promise;
  await previous;

  try {
    if (signal.aborted || !canRenderMermaid(source)) return null;

    const svg = await requestSvg(source.trim(), theme, signal);

    signal.throwIfAborted();

    if (svg === null) return null;

    const image = new Image();

    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    await image.decode();

    return image.src;
  } catch {
    return null;
  } finally {
    resolve();
  }
}
